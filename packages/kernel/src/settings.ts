import type { ExtensionId, ExtensionManifest } from "@unblock/contracts/extension";
import {
  SecretField,
  SecretsNotDeclared,
  type SettingDescriptor,
  SettingId,
  SettingInvalid,
  type SettingLayer,
  SettingNotAllowed,
  SettingNotFound,
  type SettingsEvent,
  type SettingsPageDescriptor,
  type SettingsSectionDescriptor,
  SettingsUnavailable,
  type SettingState,
  type SettingsUiSnapshot,
  STORED,
} from "@unblock/contracts/setting";
import { type ExtensionPoint, Registry, Secrets, Setting, type Stream } from "@unblock/sdk";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";

import * as Feeds from "./feeds.ts";

export interface SettingsFile {
  readonly layer: SettingLayer;
  /** A readable JSON file of setting ids and their values. */
  readonly file: string;
  /** The folder this layer's secrets are kept in, one file each. */
  readonly secrets: string;
}

export class SettingsConfig extends Context.Service<
  SettingsConfig,
  {
    /** Broadest first. A later layer's value wins. */
    readonly layers: ReadonlyArray<SettingsFile>;
    /** Optional cross-process lock around a layer's read-modify-write cycle. */
    readonly withLayerLock?: <A, E, R>(
      layer: SettingLayer,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SettingsUnavailable, R>;
    /** Optional stream notifying that a layer's file changed outside this kernel. */
    readonly externalChanges?: EffectStream.Stream<SettingLayer>;
    /**
     * Whether this is the only space. It and the user layer then keep one set of values: what the
     * space saves moves to the user layer, which takes every later change too.
     */
    readonly isOnlySpace?: Effect.Effect<boolean>;
  }
>()("unblock/kernel/SettingsConfig") {}

/** Files only the user can read. */
export class SecretStore extends Context.Service<
  SecretStore,
  {
    readonly read: (path: string) => Effect.Effect<string | undefined, SettingsUnavailable>;
    readonly write: (path: string, value: string) => Effect.Effect<void, SettingsUnavailable>;
    readonly remove: (path: string) => Effect.Effect<void, SettingsUnavailable>;
  }
>()("unblock/kernel/SecretStore") {}

interface ExtensionIdentity {
  readonly id: ExtensionId;
  readonly manifest: ExtensionManifest;
}

export class Settings extends Context.Service<
  Settings,
  {
    readonly forExtension: (extension: ExtensionIdentity) => Setting.Settings["Service"];
    /** The extension's own named secrets, in a folder of its own in the space's secrets folder. */
    readonly secretsFor: (
      extension: ExtensionIdentity,
      writable: boolean,
    ) => Secrets.Secrets["Service"];
    /** Whether `text` has a secret kept in any layer in it, one long enough not to be a common word. */
    readonly holdsSecret: Secrets.Holds;
    /** Sends a fresh snapshot when the extension that loaded, reloaded or left declares settings. */
    readonly extensionChanged: (id: ExtensionId) => Effect.Effect<void>;
    /** Whether every settings file can be read now. */
    readonly readable: Effect.Effect<boolean>;
    /** Waits until every settings file can be read, as when a person repairs one. */
    readonly repaired: Effect.Effect<void>;
    /**
     * Settings for an activation tried apart from the live one: the settings
     * declared in `registry`, with their saved values, which cannot be changed.
     */
    readonly forTrial: (
      registry: Registry["Service"],
    ) => Effect.Effect<(extension: ExtensionIdentity) => Setting.Settings["Service"]>;
  }
>()("unblock/kernel/Settings") {}

type Declared = ExtensionPoint.Contribution<SettingDescriptor, Setting.Implementation>;
type Values = Record<string, unknown>;
interface SettingsSnapshot {
  readonly settings: ReadonlyArray<SettingState>;
  readonly shared: Values | undefined;
}
type Event = Stream.Sequenced<SettingsEvent>;

const fields = (value: unknown): Values => (Predicate.isObject(value) ? { ...value } : {});

/** A client sees that a secret is stored, never what it is. */
const masked = (value: unknown, secrets: ReadonlyArray<string>) => {
  if (secrets.length === 0) return value;
  const copy = fields(value);
  for (const field of secrets) {
    if (copy[field] !== STORED) delete copy[field];
  }
  return copy;
};

const publicationKey = (state: SettingState, shared: Values | undefined) =>
  state.layer === "space" && shared && Object.hasOwn(shared, state.id)
    ? JSON.stringify([state, masked(shared[state.id], state.secrets)])
    : JSON.stringify(state);

/** The most one extension's settings may hold in a layer, whose file every extension shares. */
const OWNED_MOST = 1024 * 1024;

const isSecretField = Schema.is(SecretField);
const isSettingId = Schema.is(SettingId);

const unavailable = (file: string, why: string) =>
  new SettingsUnavailable({ reason: `Cannot use ${file}: ${why}` });

const refused = (reason: string) => Effect.fail(new Secrets.SecretsUnavailable({ reason }));

const failed = (error: SettingsUnavailable) =>
  new Secrets.SecretsUnavailable({ reason: error.reason });

const SETTLED_AFTER = 2_000;
const whenRepaired = Schedule.spaced("1 second");

const unchangeable = new SettingsUnavailable({
  reason: "Settings cannot be changed while an extension is being tried.",
});

/**
 * Settings over the declarations in `registry`. Sequences start at the time
 * they were made, so a client resuming after a restart gets a fresh snapshot.
 */
const makeFor = Effect.fnUntraced(function* (registry: Registry["Service"], writable: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const secrets = yield* SecretStore;
  const {
    layers,
    withLayerLock = <A, E, R>(_: SettingLayer, effect: Effect.Effect<A, E, R>) => effect,
    externalChanges,
    isOnlySpace = Effect.succeed(false),
  } = yield* SettingsConfig;

  const writes = yield* Semaphore.make(1);
  const events = Feeds.make<Event>();
  let sequence = yield* Clock.currentTimeMillis;
  let owners = new Set<ExtensionId>();
  let lastPublished: Map<string, string> | undefined;

  const lastRead = new Map<string, { readonly mark: string; readonly text: string }>();

  /**
   * The file's text, or undefined when there is none. It is read again only when its size, time
   * or inode changed, or it changed within `SETTLED_AFTER`, when a write could leave all three.
   */
  const readText = Effect.fnUntraced(function* (file: string) {
    const now = yield* Clock.currentTimeMillis;
    const info = yield* fs.stat(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (info === undefined) {
      lastRead.delete(file);
      return undefined;
    }
    const modified = Option.getOrUndefined(info.mtime)?.getTime();
    const mark = `${info.size} ${modified} ${Option.getOrUndefined(info.ino)}`;
    const last = lastRead.get(file);
    if (last?.mark === mark) return last.text;
    const text = yield* fs.readFileString(file);
    if (modified !== undefined && modified < now - SETTLED_AFTER)
      lastRead.set(file, { mark, text });
    else lastRead.delete(file);
    return text;
  });

  const readLayer = (file: string) =>
    Effect.gen(function* () {
      const text = yield* readText(file);
      if (text === undefined) return {};
      const parsed = yield* Effect.try({
        try: (): unknown => JSON.parse(text),
        catch: () => unavailable(file, "it is not valid JSON."),
      });
      if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
        return yield* unavailable(file, "it must hold one JSON object.");
      }
      return fields(parsed);
    }).pipe(
      Effect.catchTag("PlatformError", (error) => Effect.fail(unavailable(file, error.message))),
    );

  const writeLayer = (file: string, values: Values) => {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    return fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(temporary, `${JSON.stringify(values, null, 2)}\n`)),
      Effect.andThen(fs.rename(temporary, file)),
      Effect.onError(() => Effect.ignore(fs.remove(temporary, { force: true }))),
      Effect.mapError((error) => unavailable(file, error.message)),
    );
  };

  const readAll = Effect.forEach(layers, (entry) =>
    Effect.map(readLayer(entry.file), (values) => ({ ...entry, values })),
  );

  const declared = registry.contributions(Setting.point);
  const declaredPages = registry.contributions(Setting.pagePoint);
  const declaredSections = registry.contributions(Setting.sectionPoint);
  const uiSnapshot = Effect.all({
    pages: Effect.map(declaredPages, (all) =>
      all.map((contribution): SettingsPageDescriptor => ({
        ...contribution.descriptor,
        extensionId: contribution.extensionId,
      })),
    ),
    sections: Effect.map(declaredSections, (all) =>
      all.map((contribution): SettingsSectionDescriptor => ({
        ...contribution.descriptor,
        extensionId: contribution.extensionId,
      })),
    ),
  });
  const find = (id: string) =>
    Effect.flatMap(declared, (all) => {
      const found = all.find((contribution) => contribution.descriptor.id === id);
      return found === undefined ? Effect.fail(new SettingNotFound({ id })) : Effect.succeed(found);
    });

  /** The narrowest layer with a valid value wins; an invalid one is reported and skipped. */
  const resolve = Effect.fnUntraced(function* (
    setting: Declared,
    files: ReadonlyArray<SettingsFile & { readonly values: Values }>,
  ) {
    const { descriptor } = setting;
    let issue: string | undefined;
    for (const file of files.toReversed()) {
      if (!Object.hasOwn(file.values, descriptor.id)) continue;
      const normalized = yield* Effect.result(
        setting.implementation.normalize(file.values[descriptor.id]),
      );
      if (normalized._tag === "Success") {
        return { value: normalized.success, file, issue };
      }
      issue ??= `The ${file.layer} value was ignored: ${normalized.failure.issue}`;
    }
    return { value: descriptor.default, file: undefined, issue };
  });

  const stateOf = (setting: Declared, files: Parameters<typeof resolve>[1]) =>
    Effect.map(resolve(setting, files), ({ value, file, issue }): SettingState => ({
      ...setting.descriptor,
      extensionId: setting.extensionId,
      default: masked(setting.descriptor.default, setting.descriptor.secrets),
      value: masked(value, setting.descriptor.secrets),
      layer: file?.layer ?? "default",
      ...(issue === undefined ? {} : { issue }),
    }));

  const inspect = (id: string, layer?: SettingLayer) =>
    Effect.flatMap(find(id), (setting) =>
      Effect.flatMap(readAll, (files) =>
        stateOf(
          setting,
          layer === undefined ? files : files.filter((file) => file.layer === layer),
        ),
      ),
    );

  const layered = Effect.flatMap(
    Effect.all([declared, readAll, isOnlySpace]),
    ([all, files, isOnly]) =>
      Effect.forEach(
        files
          .filter((file) => !isOnly || file.layer !== "space")
          .flatMap((file) => all.map((setting) => ({ file, setting }))),
        ({ file, setting }) =>
          Effect.map(stateOf(setting, [file]), (state) => ({ layer: file.layer, state })),
      ),
  );

  const readSnapshot = Effect.flatMap(Effect.all([declared, readAll]), ([all, files]) =>
    Effect.map(
      Effect.forEach(all, (setting) => stateOf(setting, files)),
      (settings): SettingsSnapshot => ({
        settings,
        shared: externalChanges && files.find((file) => file.layer === "user")?.values,
      }),
    ),
  );

  const layerFile = (layer: SettingLayer) => {
    const file = layers.find((entry) => entry.layer === layer);
    return file === undefined
      ? Effect.fail(new SettingsUnavailable({ reason: `This kernel keeps no ${layer} settings.` }))
      : Effect.succeed(file);
  };

  const secretPath = (file: SettingsFile, id: string, field: string) => {
    const name = `${id}.${field}`;
    const target = path.join(file.secrets, name);
    return isSettingId(id) &&
      isSecretField(field) &&
      path.basename(target) === name &&
      path.dirname(target) === path.join(file.secrets)
      ? Effect.succeed(target)
      : Effect.fail(unavailable(target, "a secret must be kept in its layer's secrets folder."));
  };

  const announce = (state: SettingState) =>
    Effect.suspend(() =>
      events.publish({ sequence: ++sequence, item: { _tag: "Changed", setting: state } }),
    ).pipe(Effect.as(state));

  const recordPublished = ({ settings, shared }: SettingsSnapshot) => {
    lastPublished = new Map(settings.map((state) => [state.id, publicationKey(state, shared)]));
  };

  const reconcilePublished = ({ settings, shared }: SettingsSnapshot, localId?: string) =>
    Effect.gen(function* () {
      const prior = lastPublished;
      const next = new Map<string, string>();
      const diverged: Array<SettingState> = [];
      for (const state of settings) {
        const serialized = publicationKey(state, shared);
        next.set(state.id, serialized);
        if (prior !== undefined && state.id !== localId && prior.get(state.id) !== serialized) {
          diverged.push(state);
        }
      }
      lastPublished = next;
      if (prior === undefined && localId === undefined) {
        const ui = yield* uiSnapshot;
        yield* events.publish({
          sequence: ++sequence,
          item: { _tag: "Snapshot", settings, pages: ui.pages, sections: ui.sections },
        });
        return;
      }
      for (const state of diverged) {
        yield* announce(state);
      }
    });

  /** Moves what the only space saves for `settings` to the user layer. An invalid value stays. */
  const share = Effect.fnUntraced(function* (settings: ReadonlyArray<Declared>) {
    const [user, space] = yield* Effect.all([layerFile("user"), layerFile("space")]);
    const own = yield* readLayer(space.file);
    const saved = yield* Effect.filter(settings, ({ descriptor: { id }, implementation }) =>
      Object.hasOwn(own, id)
        ? Effect.isSuccess(implementation.normalize(own[id]))
        : Effect.succeed(false),
    );
    if (saved.length === 0) return;
    yield* withLayerLock(
      "user",
      Effect.gen(function* () {
        const shared = yield* readLayer(user.file);
        const emptied: Array<string> = [];
        for (const { descriptor, implementation } of saved) {
          const { id } = descriptor;
          for (const field of descriptor.secrets) {
            const [from, to] = yield* Effect.all([
              secretPath(space, id, field),
              secretPath(user, id, field),
            ]);
            const secret =
              fields(own[id])[field] === STORED ? yield* secrets.read(from) : undefined;
            yield* secret === undefined ? secrets.remove(to) : secrets.write(to, secret);
            emptied.push(from);
          }
          shared[id] = implementation.mergesKeys
            ? { ...fields(shared[id]), ...fields(own[id]) }
            : own[id];
          delete own[id];
        }
        yield* writeLayer(user.file, shared);
        yield* writeLayer(space.file, own);
        yield* Effect.forEach(emptied, secrets.remove, { discard: true });
      }),
    );
  });

  const shareIfOnly = (settings: ReadonlyArray<Declared>) =>
    Effect.flatMap(isOnlySpace, (isOnly) => (isOnly ? share(settings) : Effect.void)).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`The only space keeps settings of its own for now. ${error.message}`),
      ),
    );

  const changing = <A, E, R>(
    id: string,
    layer: SettingLayer,
    change: (isOnly: boolean) => Effect.Effect<A, E, R>,
  ) =>
    writable
      ? writes.withPermit(
          Effect.gen(function* () {
            const isOnly = yield* isOnlySpace;
            if (isOnly) yield* share([yield* find(id)]);
            return yield* withLayerLock(isOnly ? "user" : layer, change(isOnly));
          }),
        )
      : Effect.fail(unchangeable);

  const publishChange = (id: string) =>
    Effect.gen(function* () {
      const next = yield* inspect(id);
      if (externalChanges !== undefined) {
        yield* reconcilePublished(yield* readSnapshot, id);
      } else if (lastPublished !== undefined) {
        lastPublished.set(next.id, JSON.stringify(next));
      }
      return yield* announce(next);
    });

  const setLocked = (id: string, input: unknown, layer: SettingLayer) =>
    Effect.gen(function* () {
      const setting = yield* find(id);
      const normalized = yield* setting.implementation.normalize(input);
      const file = yield* layerFile(layer);
      const values = yield* readLayer(file.file);
      let value = normalized;
      if (setting.descriptor.secrets.length > 0) {
        const withoutSecrets = fields(normalized);
        const updates: Array<Effect.Effect<void, SettingsUnavailable>> = [];
        for (const field of setting.descriptor.secrets) {
          const at = yield* secretPath(file, id, field);
          const secret = withoutSecrets[field];
          if (secret === STORED) {
            if ((yield* secrets.read(at)) === undefined) {
              return yield* new SettingInvalid({
                id,
                issue: `${field} has no stored secret in the ${layer} settings. Send its value.`,
              });
            }
          } else if (typeof secret === "string" && secret !== "") {
            updates.push(secrets.write(at, secret));
            withoutSecrets[field] = STORED;
          } else {
            updates.push(secrets.remove(at));
          }
        }
        yield* Effect.all(updates, { discard: true });
        value = withoutSecrets;
      }
      const owned = Object.entries({ ...values, [id]: value }).filter(([name]) =>
        name.startsWith(`${setting.extensionId}.`),
      );
      if (JSON.stringify(owned, null, 2).length > OWNED_MOST) {
        return yield* new SettingInvalid({
          id,
          issue: `${setting.extensionId} would hold over 1 MB in the ${layer} settings.`,
        });
      }
      yield* writeLayer(file.file, { ...values, [id]: value });
      return yield* publishChange(id);
    });

  const resetLocked = (id: string, layer: SettingLayer) =>
    Effect.gen(function* () {
      const setting = yield* find(id);
      const file = yield* layerFile(layer);
      const { [id]: _removed, ...values } = yield* readLayer(file.file);
      for (const field of setting.descriptor.secrets) {
        yield* secrets.remove(yield* secretPath(file, id, field));
      }
      yield* writeLayer(file.file, values);
      return yield* publishChange(id);
    });

  const setEntry = (id: string, layer: SettingLayer, key: string, value: unknown) =>
    changing(id, layer, (isOnly) =>
      Effect.gen(function* () {
        const target = isOnly && value !== undefined ? "user" : layer;
        const state = yield* inspect(id, target);
        if (state.issue || state.secrets.length || !Predicate.isObject(state.value)) {
          return yield* new SettingInvalid({
            id,
            issue: state.issue ?? "Expected a record without secrets.",
          });
        }
        const { [key]: _removed, ...rest } = state.value;
        if (value === undefined && Object.keys(rest).length === 0)
          return yield* resetLocked(id, target);
        return yield* setLocked(id, value === undefined ? rest : { ...rest, [key]: value }, target);
      }),
    );

  const replace = (id: string, layer: SettingLayer, expected: unknown, value: unknown) =>
    changing(id, layer, (isOnly) =>
      Effect.gen(function* () {
        if (isOnly && layer === "space") return "changed" as const;
        const setting = yield* find(id);
        if (value !== undefined) {
          const read = yield* Effect.option(setting.implementation.normalize(value));
          if (Option.isNone(read) || !Equal.equals(read.value, value)) return "unreadable" as const;
        }
        const saved = yield* inspect(id, layer);
        const current = saved.layer === "default" ? undefined : saved.value;
        if (saved.issue !== undefined || !Equal.equals(current, expected)) {
          return "changed" as const;
        }
        yield* value === undefined ? resetLocked(id, layer) : setLocked(id, value, layer);
        return "saved" as const;
      }),
    );

  const changes = (mayReach: (owner: ExtensionId) => boolean) => (after: number | undefined) =>
    events.subscribe({
      snapshot: writes.withPermit(
        Effect.map(Effect.all([readSnapshot, uiSnapshot]), ([current, ui]): Event => {
          if (lastPublished === undefined) recordPublished(current);
          const { settings } = current;
          return {
            sequence,
            item: {
              _tag: "Snapshot",
              settings: settings.filter((state) => mayReach(state.extensionId)),
              pages: ui.pages.filter((page) => mayReach(page.extensionId)),
              sections: ui.sections.filter((section) => mayReach(section.extensionId)),
            },
          };
        }),
      ),
      first: (snapshot) => (after === snapshot.sequence ? [] : [snapshot]),
      again: (snapshot) => [snapshot],
      each: (event, snapshot): ReadonlyArray<Event> => {
        if (event.sequence <= snapshot.sequence) return [];
        const { item } = event;
        if (item._tag === "Changed") {
          return mayReach(item.setting.extensionId) ? [event] : [];
        }
        return [
          {
            sequence: event.sequence,
            item: {
              _tag: "Snapshot",
              settings: item.settings.filter((state) => mayReach(state.extensionId)),
              ...(item.pages === undefined
                ? {}
                : { pages: item.pages.filter((page) => mayReach(page.extensionId)) }),
              ...(item.sections === undefined
                ? {}
                : {
                    sections: item.sections.filter((section) => mayReach(section.extensionId)),
                  }),
            },
          },
        ];
      },
    });

  const extensionChanged = (id: ExtensionId) =>
    writes
      .withPermit(
        Effect.gen(function* () {
          const [allSettings, allPages, allSections] = yield* Effect.all([
            declared,
            declaredPages,
            declaredSections,
          ]);
          const now = new Set<ExtensionId>([
            ...allSettings.map((setting) => setting.extensionId),
            ...allPages.map((page) => page.extensionId),
            ...allSections.map((section) => section.extensionId),
          ]);
          const touched = owners.has(id) || now.has(id);
          owners = now;
          if (!touched) return;
          yield* shareIfOnly(allSettings.filter((setting) => setting.extensionId === id));
          const [current, ui] = yield* Effect.all([readSnapshot, uiSnapshot]);
          const { settings, shared } = current;
          if (lastPublished !== undefined) {
            for (const state of settings) {
              const previous = lastPublished.get(state.id);
              if (previous !== undefined && previous !== publicationKey(state, shared)) {
                yield* announce(state);
              }
            }
          }
          recordPublished(current);
          yield* events.publish({
            sequence: ++sequence,
            item: { _tag: "Snapshot", settings, pages: ui.pages, sections: ui.sections },
          });
        }),
      )
      .pipe(Effect.ignore);

  const forExtension = (extension: ExtensionIdentity): Setting.Settings["Service"] => {
    const reachesOthers = extension.manifest.capabilities?.includes("settings") === true;
    const mayReach = (owner: ExtensionId) => reachesOthers || owner === extension.id;
    const reachable = (id: string) =>
      Effect.flatMap(find(id), (setting) =>
        mayReach(setting.extensionId)
          ? Effect.succeed(setting)
          : Effect.fail(new SettingNotAllowed({ id })),
      );

    const read = Effect.fnUntraced(function* (id: string) {
      const setting = yield* reachable(id);
      const { value, file } = yield* resolve(setting, yield* readAll);
      const secretFields = setting.descriptor.secrets;
      if (secretFields.length === 0) return value;
      const revealed = fields(value);
      const stored = secretFields.filter((field) => revealed[field] === STORED);
      for (const field of secretFields) {
        if (typeof revealed[field] === "string") delete revealed[field];
      }
      if (stored.length === 0 || file === undefined) return revealed;
      if (
        setting.extensionId !== extension.id ||
        extension.manifest.capabilities?.includes("secrets") !== true
      ) {
        return yield* new SecretsNotDeclared({ id });
      }
      for (const field of stored) {
        const secret = yield* secrets.read(yield* secretPath(file, id, field));
        if (secret !== undefined) revealed[field] = secret;
      }
      return revealed;
    });

    return {
      list: Effect.map(readSnapshot, ({ settings }) =>
        settings.filter((state) => mayReach(state.extensionId)),
      ),
      ui: Effect.map(uiSnapshot, (snapshot): SettingsUiSnapshot => ({
        pages: snapshot.pages.filter((page) => mayReach(page.extensionId)),
        sections: snapshot.sections.filter((section) => mayReach(section.extensionId)),
      })),
      layered: Effect.map(layered, (all) => all.filter(({ state }) => mayReach(state.extensionId))),
      inspect: (id, layer) => Effect.andThen(reachable(id), inspect(id, layer)),
      set: (id, value, layer) =>
        Effect.andThen(
          reachable(id),
          changing(id, layer, (isOnly) => setLocked(id, value, isOnly ? "user" : layer)),
        ),
      reset: (id, layer) =>
        Effect.andThen(
          reachable(id),
          changing(id, layer, () => resetLocked(id, layer)),
        ),
      setEntry: (id, layer, key, value) =>
        Effect.andThen(reachable(id), setEntry(id, layer, key, value)),
      replace: (id, layer, expected, value) =>
        Effect.andThen(reachable(id), replace(id, layer, expected, value)),
      changes: changes(mayReach),
      read,
    };
  };

  const isSecretName = Schema.is(Secrets.SecretName);

  const secretsFor = (
    extension: ExtensionIdentity,
    changeable: boolean,
  ): Secrets.Secrets["Service"] => {
    const at = (name: string) => {
      if (extension.manifest.capabilities?.includes("secrets") !== true) {
        return refused(
          `${extension.id} keeps no secrets. Add "secrets" to the capabilities in its extension.json.`,
        );
      }
      const folder = layers.at(-1)?.secrets;
      if (folder === undefined) return refused("This kernel keeps no secrets.");
      if (!isSecretName(name)) return refused(`${name} is not a secret's name.`);
      return Effect.succeed(path.join(folder, extension.id, name));
    };
    const change = <A>(effect: Effect.Effect<A, Secrets.SecretsUnavailable>) =>
      changeable ? effect : refused("Secrets cannot be changed while an extension is being tried.");
    return {
      get: (name) =>
        Effect.flatMap(at(name), (file) => Effect.mapError(secrets.read(file), failed)),
      set: (name, value) =>
        change(
          Effect.flatMap(at(name), (file) => Effect.mapError(secrets.write(file, value), failed)),
        ),
      remove: (name) =>
        change(Effect.flatMap(at(name), (file) => Effect.mapError(secrets.remove(file), failed))),
    };
  };

  const holdsSecret: Secrets.Holds = Effect.fnUntraced(
    function* (text) {
      for (const { secrets: folder } of layers) {
        if (!(yield* fs.exists(folder))) continue;
        for (const name of yield* fs.readDirectory(folder, { recursive: true })) {
          const file = path.join(folder, name);
          if ((yield* fs.stat(file)).type !== "File") continue;
          const secret = yield* secrets.read(file);
          if (Secrets.partsOf(secret ?? "").some((part) => text.includes(part))) return true;
        }
      }
      return false;
    },
    Effect.mapError(({ message }) => new Secrets.SecretsUnavailable({ reason: message })),
  );

  const externalChanged = (layer: SettingLayer) =>
    writes
      .withPermit(
        Effect.gen(function* () {
          yield* shareIfOnly(yield* declared);
          yield* reconcilePublished(yield* withLayerLock(layer, readSnapshot));
        }),
      )
      .pipe(Effect.ignore);

  return {
    forExtension,
    extensionChanged,
    externalChanged,
    secretsFor,
    holdsSecret,
    readable: Effect.isSuccess(readAll),
    repaired: Effect.asVoid(Effect.orDie(Effect.retry(readAll, whenRepaired))),
  };
});

export const layer = Layer.effect(
  Settings,
  Effect.gen(function* () {
    const config = yield* SettingsConfig;
    const live = yield* makeFor(yield* Registry, true);
    if (config.externalChanges !== undefined) {
      yield* config.externalChanges.pipe(
        EffectStream.runForEach((changedLayer) => live.externalChanged(changedLayer)),
        Effect.forkScoped,
      );
    }
    const services = yield* Effect.context<
      FileSystem.FileSystem | Path.Path | SecretStore | SettingsConfig
    >();
    return Settings.of({
      forExtension: live.forExtension,
      extensionChanged: live.extensionChanged,
      readable: live.readable,
      repaired: live.repaired,
      secretsFor: live.secretsFor,
      holdsSecret: live.holdsSecret,
      forTrial: (registry) =>
        makeFor(registry, false).pipe(
          Effect.map(({ forExtension }) => forExtension),
          Effect.provideContext(services),
        ),
    });
  }),
);
