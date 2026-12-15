import { CommandDescriptor } from "@unblock/contracts/command";
import type { ExtensionId } from "@unblock/contracts/extension";
import { SettingDescriptor } from "@unblock/contracts/setting";
import { StreamDescriptor } from "@unblock/contracts/stream";
import { Theme as ThemeDescriptor } from "@unblock/contracts/theme";
import { Command, ExtensionPoint, Registry, Setting, Stream, Theme } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as EffectStream from "effect/Stream";

type AnyContribution = ExtensionPoint.Contribution<unknown, unknown>;

export const make = () => {
  const byPoint = new Map<string, Array<AnyContribution>>();
  const snapshots = new Map<string, ReadonlyArray<AnyContribution>>();
  const descriptorSnapshots = new Map<
    string,
    ReadonlyArray<{ readonly extensionId: ExtensionId; readonly descriptor: unknown }>
  >();
  const listeners = new Set<(pointId: string) => void>();
  const changed = (pointId: string) => {
    snapshots.delete(pointId);
    descriptorSnapshots.delete(pointId);
    for (const listener of listeners) listener(pointId);
  };

  const EMPTY: ReadonlyArray<AnyContribution> = Object.freeze([]);
  const listed = <Descriptor, Implementation>(
    point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
  ) => {
    let cached = snapshots.get(point.id);
    if (cached === undefined) {
      const list = byPoint.get(point.id);
      cached = list === undefined || list.length === 0 ? EMPTY : Object.freeze([...list]);
      snapshots.set(point.id, cached);
    }
    // The map is keyed by point id, and a point's id fixes its types.
    return cached as ReadonlyArray<ExtensionPoint.Contribution<Descriptor, Implementation>>;
  };
  const listedDescriptors = <Descriptor, Implementation>(
    point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
  ) => {
    let cached = descriptorSnapshots.get(point.id);
    if (cached === undefined) {
      const all = listed(point);
      cached = Object.freeze(
        all.map(({ extensionId, descriptor }) => ({ extensionId, descriptor })),
      );
      descriptorSnapshots.set(point.id, cached);
    }
    return cached as ReadonlyArray<{
      readonly extensionId: ExtensionId;
      readonly descriptor: Descriptor;
    }>;
  };
  const contributions = <Descriptor, Implementation>(
    point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
  ) => Effect.sync(() => listed(point));
  const watch = <Descriptor, Implementation>(
    point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
  ) =>
    EffectStream.callback<ReadonlyArray<ExtensionPoint.Contribution<Descriptor, Implementation>>>(
      (queue) => {
        const current = () => Queue.offerUnsafe(queue, listed(point));
        const listener = (pointId: string) => {
          if (pointId === point.id) current();
        };
        return Effect.gen(function* () {
          listeners.add(listener);
          yield* Effect.addFinalizer(() => Effect.sync(() => listeners.delete(listener)));
          current();
        });
      },
      { bufferSize: 1, strategy: "sliding" },
    );

  return Registry.of({
    contribute: (point, contribution) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const list = byPoint.get(point.id) ?? [];
          list.push(contribution);
          byPoint.set(point.id, list);
          changed(point.id);
        }),
        () =>
          Effect.sync(() => {
            const list = byPoint.get(point.id) ?? [];
            const index = list.indexOf(contribution);
            if (index !== -1) list.splice(index, 1);
            changed(point.id);
          }),
      ),
    descriptors: (point) => Effect.sync(() => listedDescriptors(point)),
    contributions,
    watch,
  });
};

type Validate = (descriptor: unknown) => Effect.Effect<unknown, { readonly message: string }>;

const MAX_AGENT_COMMAND_ID = 64;

const decodeCommand = Schema.decodeUnknownEffect(CommandDescriptor);
const validateCommand: Validate = (descriptor) =>
  Effect.flatMap(decodeCommand(descriptor), (command) =>
    (command.expose.includes("agent") || command.expose.includes("link")) &&
    command.id.length > MAX_AGENT_COMMAND_ID
      ? Effect.fail({
          message: `a command exposed to agents or links needs an id of ${MAX_AGENT_COMMAND_ID} characters or less`,
        })
      : Effect.void,
  );

/** The points whose descriptors name their owner. */
const owned: Record<string, Validate> = {
  [Command.point.id]: validateCommand,
  [Stream.point.id]: Schema.decodeUnknownEffect(StreamDescriptor),
  [Setting.point.id]: Schema.decodeUnknownEffect(SettingDescriptor),
};

const kernelPoints: Record<string, Validate> = {
  ...owned,
  [Theme.point.id]: Schema.decodeUnknownEffect(ThemeDescriptor),
};

/** A deep copy of plain data that cannot be changed. Anything else, a function, is kept as it is. */
const frozenCopy = <A>(value: A): A => {
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy)) as A;
  if (!Predicate.isObject(value) || typeof value === "function") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.freeze(
    Object.fromEntries(Object.entries(value).map(([key, field]) => [key, frozenCopy(field)])),
  ) as A;
};

/**
 * The registry one extension sees. Every contribution is recorded as that
 * extension's, and one to a point the kernel defines must be a valid
 * descriptor whose id starts with the extension's id. It reads every
 * descriptor, but implementations only of its own contributions, of those
 * to a point it defines and of those a point's owner offered on it; only the
 * owner may offer, and the kernel's points' implementations stay with the
 * kernel. A descriptor is copied and frozen when it is contributed, so what
 * the kernel checked cannot change afterwards.
 */
export const forExtension = (
  registry: Registry["Service"],
  extensionId: ExtensionId,
): Registry["Service"] => {
  const readable =
    <Descriptor, Implementation>(
      point: ExtensionPoint.ExtensionPoint<Descriptor, Implementation>,
    ) =>
    (all: ReadonlyArray<ExtensionPoint.Contribution<Descriptor, Implementation>>) => {
      if (Object.hasOwn(kernelPoints, point.id)) return [];
      if (point.id.startsWith(`${extensionId}/`)) return all;
      return all.filter(
        (contribution) =>
          contribution.extensionId === extensionId ||
          (contribution.offered === true && point.id.startsWith(`${contribution.extensionId}/`)),
      );
    };
  return {
    descriptors: registry.descriptors,
    contributions: (point) => Effect.map(registry.contributions(point), readable(point)),
    watch: (point) => EffectStream.map(registry.watch(point), readable(point)),
    contribute: (point, contribution) =>
      Effect.gen(function* () {
        if (contribution.offered === true && !point.id.startsWith(`${extensionId}/`)) {
          return yield* new ExtensionPoint.ContributionRefused({
            point: point.id,
            reason: `only the extension that defines ${point.id} may offer on it`,
          });
        }
        const descriptor = frozenCopy(
          Object.hasOwn(owned, point.id)
            ? { ...contribution.descriptor, extensionId }
            : contribution.descriptor,
        );
        const validate = Object.hasOwn(kernelPoints, point.id) ? kernelPoints[point.id] : undefined;
        if (validate !== undefined) {
          const refused = (reason: string) =>
            new ExtensionPoint.ContributionRefused({ point: point.id, reason });
          yield* validate(descriptor).pipe(Effect.mapError((error) => refused(error.message)));
          const id = Predicate.hasProperty(descriptor, "id") ? String(descriptor.id) : "";
          if (!id.startsWith(`${extensionId}.`)) {
            return yield* refused(`its id must start with "${extensionId}."`);
          }
        }
        yield* registry.contribute(
          point,
          Object.freeze({ ...contribution, extensionId, descriptor }),
        );
      }),
  };
};

export const layer = Layer.sync(Registry, make);
