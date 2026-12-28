import * as NodeCrypto from "node:crypto";

import {
  hold,
  type Kind,
  type Listed,
  NEEDS_APPROVAL,
  plainly,
  reader,
  SyncFailed,
  toItsEnd,
  unreadable,
} from "@unblock/extension-sync/kind";
import { seemsSecret } from "@unblock/extension-sync/secrets";
import { Collection, Store } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Servers from "./servers.ts";

/** Names held to the rules a person's are, in the one spelling they are kept in. */
const Names = (problem: (names: ReadonlyArray<string>) => string | undefined) =>
  Schema.Array(Schema.String).check(Schema.makeFilter((names) => problem(names) ?? true));

/** How a server is reached, and the names of what it is given, never a value. */
const Shape = Schema.Union([
  Schema.Struct({
    command: Servers.Transport.command,
    args: Servers.Transport.args,
    variables: Names(Servers.variablesProblem),
  }),
  Schema.Struct({
    url: Servers.Url,
    headers: Names((names) =>
      names.some((name) => name !== name.toLowerCase())
        ? "a header's name is in lower case"
        : Servers.headersProblem(names),
    ),
  }),
]);
type Shape = typeof Shape.Type;
/** A server as it syncs, with whether it is on for every thread. */
const Value = Schema.Struct({ server: Shape, on: Schema.Boolean });

/** Servers a person here let run or be reached, by hash. */
const Approvals = Collection.make("approvals", {
  schema: Schema.Struct({ key: Schema.String }),
  key: "key",
});

const read = reader(Value);
const encode = Schema.encodeSync(Shape);
const isName = Schema.is(Servers.ServerName);
const failed = (error: { readonly message: string }) => new SyncFailed({ reason: error.message });

const shapeOf = (server: Servers.Server): Shape | undefined => {
  const kind = Servers.kindOf(server);
  if (kind?.kind === "program") {
    const variables = Object.keys(server.env).toSorted();
    return { command: kind.command, args: server.args, variables };
  }
  return typeof kind?.url === "string"
    ? { url: kind.url, headers: Object.keys(server.headers ?? {}).toSorted() }
    : undefined;
};

const hashOf = (parts: ReadonlyArray<unknown>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const approvalOf = (name: string, shape: Shape) => hashOf([name, encode(shape)]);

const quoted = (word: string) =>
  /^[\w@%+=:,./-]+$/.test(word) ? word : `'${plainly(word).replaceAll("'", "'\\''")}'`;

/** What a person lets happen, with nothing left out. */
const asked = (shape: Shape) =>
  "command" in shape
    ? { runs: [[shape.command, ...shape.args].map(quoted).join(" ")] }
    : { sends: plainly(shape.url) };

/** The names a server takes, with what is new or gone against the version here. */
const takes = (shape: Shape, here: Shape | undefined) => {
  const [next, last] = [shape, here].map((each) =>
    each === undefined
      ? undefined
      : "command" in each
        ? each.variables.map((name) => `variable ${name}`)
        : each.headers.map((name) => `header ${name}`),
  );
  const isNew = (name: string) => last !== undefined && !last.includes(name);
  return [
    ...(next ?? []).map((name) => (isNew(name) ? `+ ${name}` : name)),
    ...(last ?? []).filter((name) => !next?.includes(name)).map((name) => `- ${name}`),
  ];
};

/** What a person looks at when they give a server its values. Any other hash is another server. */
export const versionOf = (server: Servers.Server) => {
  const shape = shapeOf(server);
  // A secret address is told apart by what may be said of it.
  const { name, url, headers = {} } = server;
  return shape === undefined
    ? hashOf([name, typeof url === "object" ? url.origin : "", Object.keys(headers).toSorted()])
    : approvalOf(name, shape);
};

/** All that travels of a server, as one text to look for secrets in. */
const textOf = (shape: Shape) =>
  "command" in shape
    ? [[shape.command, ...shape.args].join(" "), ...shape.variables].join("\n")
    : [shape.url, ...shape.headers].join("\n");

/** Shares how each MCP server is reached. Its values and the switches of projects and threads stay here. */
export const make = Effect.fnUntraced(function* (options: {
  readonly store: Servers.ServerStore;
  /** After a server's configuration is stored. */
  readonly changed: (name: string) => Effect.Effect<void>;
  readonly remove: (name: string) => Effect.Effect<void, { readonly message: string }>;
  /** Runs with the servers to itself. */
  readonly alone: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}) {
  const { store } = options;
  const approvals = yield* Store.collection(Approvals);

  const list = Effect.fnUntraced(function* (known: ReadonlyArray<string>) {
    const all = new Map<string, Listed>(known.map((name) => [name, { title: name }]));
    for (const server of yield* store.all) {
      const [title, shape] = [server.name, shapeOf(server)];
      if (shape === undefined) {
        all.set(title, { title, held: "Its URL is a secret, so it stays on this computer." });
      } else if (seemsSecret(textOf(shape))) {
        const [what, where] = "command" in shape ? ["command", "variable"] : ["URL", "header"];
        const held = `Its ${what} seems to have a secret in it, so it stays on this computer. Put the secret in a ${where}.`;
        all.set(title, { title, held });
      } else {
        const missing = yield* store.missing(server);
        const value = { server: encode(shape), on: server.enabled };
        const needs = { values: missing, hash: approvalOf(title, shape), ...asked(shape) };
        all.set(title, { title, value, ...(missing.length === 0 ? {} : { needs }) });
      }
    }
    return all;
  });

  const put = Effect.fnUntraced(function* (name: string, expected: unknown, wanted: unknown) {
    const now = (yield* list([name])).get(name);
    if (now === undefined || now.held !== undefined || !Equal.equals(now.value, expected)) {
      return "changed" as const;
    }
    if (wanted === undefined) {
      yield* options.remove(name);
      return "saved" as const;
    }
    const value = read(wanted);
    if (!isName(name) || value === undefined) return unreadable;
    const { server: shape, on } = value;
    const here = read(now.value)?.server;
    const runsMore = on || !Equal.equals(here, shape);
    const problem = "url" in shape ? Servers.urlProblem(shape.url) : undefined;
    if (problem !== undefined) return hold(problem);
    const hash = approvalOf(name, shape);
    if (runsMore && Option.isNone(yield* approvals.get(hash))) {
      const names = { takes: takes(shape, here) };
      return hold(NEEDS_APPROVAL, {
        hash,
        ...asked(shape),
        ...names,
        ...(on ? {} : { isOff: true }),
      });
    }
    yield* store.arrive(name, shape, on);
    yield* options.changed(name);
    return "saved" as const;
  });

  const kind: Kind = {
    list: (known) => Effect.mapError(list(known), failed),
    replace: (name, expected, value) =>
      options
        .alone(Effect.uninterruptible(put(name, expected, value)))
        .pipe(Effect.mapError(failed), toItsEnd),
    changed: Stream.orDie(store.watch),
    approve: (_, hash) => Effect.mapError(approvals.put({ key: hash }), failed),
  };

  return {
    kind,
    /** What a person set here may come back here, as when a change is undone. */
    allow: Effect.fnUntraced(function* (server: Servers.Server) {
      const shape = shapeOf(server);
      if (shape !== undefined) yield* approvals.put({ key: approvalOf(server.name, shape) });
    }),
  };
});
