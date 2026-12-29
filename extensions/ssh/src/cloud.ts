import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { isIP } from "node:net";
import * as path from "node:path";
import { promisify } from "node:util";

import { Command } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Provider from "./provider.ts";
import * as Ssh from "./ssh.ts";

export const Source = Schema.Struct({
  provider: Schema.NonEmptyString,
  resource: Schema.NonEmptyString,
});
export type Source = typeof Source.Type;

export const Providers = Command.make("ssh.providers", {
  title: "List cloud machine providers",
  description: "Lists enabled extensions that can connect machines over SSH.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Schema.Struct({
    providers: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        title: Schema.String,
        icon: Schema.optional(Schema.String),
        canStop: Schema.Boolean,
        canResume: Schema.Boolean,
      }),
    ),
  }),
});

export const Resources = Command.make("ssh.resources", {
  title: "List cloud machines",
  description: "Checks provider status without opening SSH connections.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({ provider: Schema.NonEmptyString }),
  output: Schema.Struct({
    account: Schema.optional(Provider.Account),
    error: Schema.optional(Schema.String),
    resources: Schema.Array(
      Schema.Struct({
        ...Provider.Resource.fields,
        host: Schema.String,
        connected: Schema.Boolean,
      }),
    ),
  }),
});

export const Account = Command.make("ssh.account", {
  title: "Sign in or out of a cloud provider",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({
    provider: Schema.NonEmptyString,
    action: Schema.Literals(["signIn", "wait", "cancel", "signOut"]),
    flow: Schema.optional(Schema.NonEmptyString),
  }),
  output: Schema.Struct({
    flow: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String),
  }),
});

export const Control = Command.make("ssh.cloud", {
  title: "Manage a cloud machine",
  description:
    "Connects or disconnects Unblock, or explicitly stops or resumes a machine. Resuming can incur charges. Stopping interrupts work.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({
    ...Source.fields,
    action: Schema.Literals(["connect", "disconnect", "stop", "resume"]),
  }),
  output: Schema.Struct({ host: Schema.String }),
});

export const alias = ({ provider, resource }: Source) =>
  `cloud-${provider.slice(0, 20)}-${createHash("sha256")
    .update(JSON.stringify([provider, resource]))
    .digest("hex")
    .slice(0, 20)}`;

export interface Target {
  readonly alias: string;
  readonly endpoint: Provider.Address & { readonly instance?: string };
  readonly identity: string;
  readonly knownHosts: string;
}

const validAddress = ({ host, user, port }: Provider.Address) =>
  (isIP(host) || /^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host)) &&
  /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(user) &&
  Number.isInteger(port) &&
  port >= 1 &&
  port <= 65535;

const keygen = promisify(execFile);
const keyPair = async (dir: string) => {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const identity = path.join(dir, "id_ed25519");
  if (!existsSync(identity)) {
    await keygen("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "unblock", "-f", identity]);
  }
  return { identity, publicKey: (await fs.readFile(identity + ".pub", "utf8")).trim() };
};

export const target = (
  directory: string,
  host: string,
  authorize: (key: string) => Effect.Effect<Provider.Endpoint, Command.Failure>,
) =>
  Effect.gen(function* () {
    const dir = path.join(directory, host);
    const { identity, publicKey } = yield* Effect.tryPromise({
      try: () => keyPair(dir),
      catch: () =>
        new Command.Failure({
          reason: "Couldn't load the cloud machine key. Check ssh-keygen and the data folder.",
        }),
    });
    const endpoint = yield* authorize(publicKey);
    if (
      !validAddress(endpoint) ||
      !/^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [a-zA-Z0-9+/]+={0,2}$/.test(
        endpoint.hostKey,
      )
    )
      return yield* new Command.Failure({
        reason: "The provider returned an invalid SSH address or host key.",
      });
    const knownHosts = path.join(dir, "known_hosts");
    yield* Effect.tryPromise({
      try: () => fs.writeFile(knownHosts, host + " " + endpoint.hostKey + "\n", { mode: 0o600 }),
      catch: () => new Command.Failure({ reason: "Couldn't save the provider's SSH host key." }),
    });
    return { alias: host, endpoint, identity, knownHosts };
  });

const deauthorize = (connection: Target) =>
  Effect.gen(function* () {
    const line = yield* Effect.tryPromise(() => fs.readFile(connection.identity + ".pub", "utf8"));
    const key = /^ssh-ed25519 ([a-zA-Z0-9+/]+={0,2}) /.exec(line)?.[1];
    if (!key) return;
    const script = `set -eu
file="$HOME/.ssh/authorized_keys"
[ -f "$file" ] && [ ! -L "$file" ] || exit 0
tmp=$(mktemp -d "$HOME/.ssh/unblock.XXXXXX")
trap 'rm -f "$tmp/before" "$tmp/after"; rmdir "$tmp"' EXIT
umask 077
cat "$file" >"$tmp/before"
awk -v key="${key}" '$1 != "ssh-ed25519" || $2 != key' "$tmp/before" >"$tmp/after"
cmp -s "$tmp/before" "$file" || exit 1
cmp -s "$tmp/before" "$tmp/after" || mv "$tmp/after" "$file"`;
    yield* Ssh.run(connection, "sh -s", Buffer.from(script));
  }).pipe(Effect.timeout("5 seconds"), Effect.ignore);

export const removeKeys = (directory: string, host: string) =>
  Effect.tryPromise(async () => {
    await Promise.all(
      ["id_ed25519", "id_ed25519.pub", "known_hosts"].map((file) =>
        fs.rm(path.join(directory, host, file), { force: true }),
      ),
    );
  }).pipe(Effect.isSuccess);

export const forget = Effect.fnUntraced(function* (
  directory: string,
  provider: string,
  hosts: readonly string[],
  resources: readonly Provider.Resource[],
) {
  const listed = new Map(resources.map((row) => [alias({ provider, resource: row.id }), row]));
  const keys = new Set([...hosts, ...listed.keys()]);
  const removed = yield* Effect.forEach(
    keys,
    (host) =>
      Effect.gen(function* () {
        const dir = path.join(directory, host);
        const identity = path.join(dir, "id_ed25519");
        const knownHosts = path.join(dir, "known_hosts");
        if (!existsSync(dir)) return true;
        const row = listed.get(host);
        if (
          row?.state === "running" &&
          row.ssh &&
          validAddress(row.ssh) &&
          existsSync(knownHosts)
        ) {
          yield* deauthorize({ alias: host, endpoint: row.ssh, identity, knownHosts });
        }
        return yield* removeKeys(directory, host);
      }),
    { concurrency: 4 },
  );
  return removed.every(Boolean);
});
