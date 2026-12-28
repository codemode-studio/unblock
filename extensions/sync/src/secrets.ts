import { ExtensionPoint, Extensions, Registry, Secrets } from "@unblock/sdk";
import * as Effect from "effect/Effect";

import { valued } from "./entry.ts";
import { type Kind, type Listed, SyncFailed } from "./kind.ts";

export const { holdsToken, seemsSecret } = Secrets;

/** Secrets a person saved as plain values, which the kernel doesn't know. Only sync reads them. */
export const point = ExtensionPoint.make<
  { readonly title: string },
  { readonly values: Effect.Effect<ReadonlyArray<string>, { readonly message: string }> }
>("sync/secrets");

const decoded = (text: string) =>
  text.replace(/(?:%[0-9a-f]{2})+/gi, (escaped) => {
    try {
      return decodeURIComponent(escaped);
    } catch {
      return escaped;
    }
  });

/** Every piece of text in a value. */
export const textOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "object" && value !== null
      ? Object.values(value).map(textOf).join("\n")
      : "";

const HELD =
  "It has a secret in it that this computer keeps, so it stays here. Take the secret out.";

/**
 * Holds what a kind lists with a secret in it that this space knows, before anyone else sees it:
 * one the kernel keeps or one offered at the point, raw or percent-encoded. No other place knows
 * them all. It waits for the extensions the kernel started with, so none is missing.
 */
export const guard = Effect.gen(function* () {
  const registry = yield* Registry;
  const { started, holdsSecret } = yield* Extensions.Extensions;
  const find = Effect.fnUntraced(function* (listed: ReadonlyMap<string, Listed>) {
    yield* started;
    const forms = [...listed.values()].map(({ value }) => {
      const text = textOf(value);
      return [text, text.replaceAll("\n", " "), decoded(text)].join("\n");
    });
    const keepers = yield* registry.contributions(point);
    const values = (yield* Effect.forEach(keepers, (each) => each.implementation.values)).flat();
    // Each question reads every stored secret, so all texts are one unless something is found.
    const isAny = forms.length > 0 && (yield* holdsSecret(forms.join("\n")));
    const found = yield* Effect.forEach(forms, (form) => {
      const isPlain = values.some((value) => form.includes(value));
      return isPlain || !isAny ? Effect.succeed(isPlain) : holdsSecret(form);
    });
    return new Map(
      [...listed].map(([id, { value, ...item }], at) => [
        id,
        found[at] ? { ...item, held: item.held ?? HELD } : { ...item, ...valued(value) },
      ]),
    );
  });
  return (kind: Kind): Kind => ({
    ...kind,
    list: (known, isKept) =>
      kind.list(known, isKept).pipe(
        Effect.flatMap(find),
        Effect.mapError(({ message }) => new SyncFailed({ reason: message })),
      ),
  });
});
