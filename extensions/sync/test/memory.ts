import type { Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Stream from "effect/Stream";

import type { Kind } from "../src/kind.ts";

type Step = <A>(run: () => A) => Effect.Effect<A>;

/** A store kept in `db`, by step, so a test can put something in between. */
export const storage = (
  db: Map<string, unknown>,
  step: Step = Effect.sync,
  saves: (document: unknown) => void = () => {},
): Store.Storage["Service"] => ({
  declare: () => Effect.void,
  get: (name, key) => step(() => db.get(`${name}/${key}`)),
  put: (name, key, _, document) =>
    step(() => {
      saves(document);
      db.set(`${name}/${key}`, document);
    }),
  delete: (name, key) => step(() => void db.delete(`${name}/${key}`)),
  query: (name) =>
    step(() => [...db].flatMap(([key, value]) => (key.startsWith(`${name}/`) ? [value] : []))),
  watch: () => Stream.never,
  getValue: (key) => step(() => db.get(key)),
  setValue: (key, value) => step(() => void db.set(key, value)),
  deleteValue: (key) => step(() => void db.delete(key)),
});

/** The settings `ids` names now, kept in `settings`. */
export const kind = (
  ids: () => ReadonlyArray<string>,
  settings: Map<string, unknown>,
  step: Step = Effect.sync,
): Kind => ({
  list: () => step(() => new Map(ids().map((id) => [id, { title: id, value: settings.get(id) }]))),
  replace: (id, expected, value) =>
    step(() => {
      if (!Equal.equals(settings.get(id), expected)) return "changed";
      if (value === undefined) settings.delete(id);
      else settings.set(id, value);
      return "saved";
    }),
});
