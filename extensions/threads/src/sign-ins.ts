import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProviderAuth,
} from "@unblock/orchestration-contracts";
import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { type Descriptor, SignInFolder, accountShownTo } from "./provider.ts";

const Account = Schema.Struct({
  id: ProviderInstanceId,
  name: Schema.String,
  driver: ProviderDriverKind,
  accentColor: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  available: Schema.Boolean,
  installed: Schema.optional(Schema.Boolean),
  hasModels: Schema.Boolean,
  auth: Schema.optional(
    Schema.Struct({
      status: ServerProviderAuth.fields.status,
      label: ServerProviderAuth.fields.label,
    }),
  ),
  signIn: Schema.optional(SignInFolder),
});
type Account = typeof Account.Type;

export const SignIn = Schema.Struct({ ...Account.fields, spaces: Schema.Array(Schema.String) });
export type SignIn = typeof SignIn.Type;

export interface SpaceAccounts {
  readonly space: string;
  readonly accounts: ReadonlyArray<Account>;
}

const SignIns = Command.make("threads.signIns", {
  title: "List agent sign-ins across spaces",
  description:
    "Each agent's sign-in on this machine with its plan and the spaces that use it. Spaces that share a sign-in are listed together. A stopped space is listed as it last ran.",
  access: "read",
  expose: ["palette", "cli"],
  acceptsLinks: true,
  input: Schema.Struct({}),
  output: Schema.Array(SignIn),
});

const FILE = "sign-ins.json";
const Saved = Schema.fromJsonString(Schema.Array(Account));
const decode = Schema.decodeUnknownEffect(Saved);
const encode = Schema.encodeEffect(Saved);

const accountOf = (descriptor: Descriptor): Account => ({
  id: descriptor.id,
  name: descriptor.name,
  driver: descriptor.driver,
  ...(descriptor.accentColor === undefined ? {} : { accentColor: descriptor.accentColor }),
  ...(descriptor.version === undefined ? {} : { version: descriptor.version }),
  available: descriptor.available,
  ...(descriptor.installed === undefined ? {} : { installed: descriptor.installed }),
  hasModels: (descriptor.models?.length ?? 0) > 0,
  ...(descriptor.auth === undefined
    ? {}
    : {
        auth: {
          status: descriptor.auth.status,
          ...(descriptor.auth.label === undefined ? {} : { label: descriptor.auth.label }),
        },
      }),
  ...(descriptor.signIn === undefined ? {} : { signIn: descriptor.signIn }),
});

const checked = (account: Account) => account.available || account.installed !== undefined;

const resolved = (folder: string) =>
  folder === ""
    ? ""
    : NodePath.resolve(folder.replace(/^~(?=$|\/)/, () => NodeOS.homedir()));

/** Puts the spaces that use one sign-in of an agent together, the shared sign-in first. */
export const group = (spaces: ReadonlyArray<SpaceAccounts>): ReadonlyArray<SignIn> => {
  const shared = new Map<string, string>();
  for (const { accounts } of spaces) {
    for (const { id, signIn } of accounts) {
      if (!signIn?.own && !shared.has(id)) shared.set(id, resolved(signIn?.folder ?? ""));
    }
  }
  const groups = new Map<string, { account: Account; spaces: Array<string> }>();
  for (const { space, accounts } of spaces) {
    for (const account of accounts) {
      const folder = resolved(account.signIn?.folder ?? "");
      const own = account.signIn?.own === true && shared.get(account.id) !== folder;
      const key = JSON.stringify([account.id, own ? folder : null]);
      const found = groups.get(key);
      if (found) found.spaces.push(space);
      else {
        const signIn = account.signIn && { ...account.signIn, own };
        groups.set(key, { account: { ...account, ...(signIn && { signIn }) }, spaces: [space] });
      }
    }
  }
  return [...groups.values()]
    .map((each) => ({ ...each.account, spaces: each.spaces }))
    .toSorted((a, b) => Number(a.signIn?.own ?? false) - Number(b.signIn?.own ?? false));
};

const read = (file: string) =>
  Effect.tryPromise(() => NodeFS.readFile(file, "utf8")).pipe(
    Effect.flatMap(decode),
    Effect.orElseSucceed((): ReadonlyArray<Account> => []),
  );

/** `folder` is this extension's data in the space, `<home>/spaces/<space>/data/threads`. */
export const register = (
  agents: {
    readonly list: Effect.Effect<ReadonlyArray<Descriptor>>;
    readonly changes: Stream.Stream<ReadonlyArray<Descriptor>>;
  },
  folder: string,
) =>
  Effect.gen(function* () {
    const own = NodePath.join(folder, FILE);
    const inSpace = NodePath.relative(NodePath.resolve(folder, "../.."), own);
    const root = NodePath.resolve(folder, "../../..");
    const space = NodePath.basename(NodePath.resolve(folder, "../.."));

    let last = yield* read(own);
    const save = (descriptors: ReadonlyArray<Descriptor>) =>
      Effect.gen(function* () {
        const next = descriptors.map(accountOf).flatMap((account) => {
          const known = checked(account) ? account : last.find(({ id }) => id === account.id);
          return known === undefined ? [] : [known];
        });
        const text = yield* encode(next);
        if (text === (yield* encode(last))) return;
        yield* Effect.tryPromise(async () => {
          await NodeFS.writeFile(own + ".tmp", text, { mode: 0o600 });
          await NodeFS.rename(own + ".tmp", own);
        });
        last = next;
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("Could not save the agents' sign-ins", cause)),
      );
    yield* agents.changes.pipe(Stream.runForEach(save), Effect.forkScoped);

    const others = Effect.gen(function* () {
      const entries = yield* Effect.tryPromise(() =>
        NodeFS.readdir(root, { withFileTypes: true }),
      ).pipe(Effect.orElseSucceed(() => []));
      const names = entries
        .filter((entry) => entry.isDirectory() && entry.name !== space)
        .map(({ name }) => name)
        .toSorted();
      return yield* Effect.forEach(
        names,
        (name) =>
          Effect.map(read(NodePath.join(root, name, inSpace)), (accounts) => ({
            space: name,
            accounts,
          })),
        { concurrency: 8 },
      );
    });

    yield* Command.handle(SignIns, (_, caller) =>
      Effect.gen(function* () {
        const accounts = (yield* agents.list).map(accountOf);
        if (accountShownTo(caller)) return group([{ space, accounts }, ...(yield* others)]);
        return group([{ space, accounts }]).map(({ signIn: _signIn, ...each }) => each);
      }),
    );
  });
