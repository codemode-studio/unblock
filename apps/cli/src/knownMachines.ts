import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import { AccessLevel } from "@unblock/contracts/caller";
import { MachineId } from "@unblock/contracts/machine";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A short name for a machine. It holds no `:`, `.` or `/`, so it never reads as an address. */
export const Alias = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)),
);
export type Alias = typeof Alias.Type;

/** Where the machine was reached or says it can be, by the route that makes it reachable. */
export const SavedAddress = Schema.Struct({
  url: Schema.String,
  route: Schema.String,
  order: Schema.Int,
});
export type SavedAddress = typeof SavedAddress.Type;

export const KnownMachine = Schema.Struct({
  alias: Alias,
  /** The key the machine proved when this device paired, its pin from then on. */
  id: MachineId,
  /** The first of `addresses`, kept for files written before them. */
  url: Schema.String,
  /** Every address to try, best first. */
  addresses: Schema.optional(Schema.Array(SavedAddress)),
  level: AccessLevel,
  pairedAt: Schema.Int,
});
export type KnownMachine = typeof KnownMachine.Type;

/** The addresses to try for `machine`, best first; a record from before addresses has its one URL. */
export const addressesOf = (machine: KnownMachine): ReadonlyArray<SavedAddress> =>
  machine.addresses === undefined || machine.addresses.length === 0
    ? [{ url: machine.url, route: "direct", order: 0 }]
    : machine.addresses;

/** `machine` keeping only `addresses`, in order, its `url` the first. */
export const withAddresses = (
  machine: KnownMachine,
  addresses: ReadonlyArray<SavedAddress>,
): KnownMachine => {
  const kept = addresses.filter(
    (address, index) => addresses.findIndex((other) => other.url === address.url) === index,
  );
  return { ...machine, url: kept[0]?.url ?? machine.url, addresses: kept };
};

const KnownMachinesFile = Schema.Struct({
  version: Schema.Literal(1),
  machines: Schema.Array(KnownMachine),
});
type KnownMachinesFile = typeof KnownMachinesFile.Type;

export class KnownMachinesUnavailable extends Schema.TaggedError<KnownMachinesUnavailable>()(
  "KnownMachinesUnavailable",
  { path: Schema.String, reason: Schema.String },
) {
  override get message() {
    return `Can't use the paired machines in ${this.path}: ${this.reason} Fix or remove the file.`;
  }
}

export class MachineNotKnown extends Schema.TaggedError<MachineNotKnown>()("MachineNotKnown", {
  target: Schema.String,
}) {
  override get message() {
    return `No paired machine is called ${this.target}. Pair with it first: un connect <address>.`;
  }
}

export class AliasTaken extends Schema.TaggedError<AliasTaken>()("AliasTaken", {
  alias: Schema.String,
}) {
  override get message() {
    return `Another machine is already saved as ${this.alias}. Name this one with --as.`;
  }
}

export class AddressInvalid extends Schema.TaggedError<AddressInvalid>()("AddressInvalid", {
  address: Schema.String,
}) {
  override get message() {
    return `${this.address} isn't a machine's address. Give it as host:port or ws://host:port/ws.`;
  }
}

/** The channel's URL for `address`, given as `host:port` or as a `ws://` URL. */
export const urlOf = (address: string) =>
  Effect.try({
    try: () => {
      const url = new URL(/^[a-z]+:\/\//i.test(address) ? address : `ws://${address}`);
      if (url.protocol !== "ws:" || url.port === "" || url.search !== "" || url.hash !== "") {
        throw new Error("not a channel address");
      }
      if (url.pathname === "/") url.pathname = "/ws";
      return url.href;
    },
    catch: () => new AddressInvalid({ address }),
  });

const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(KnownMachinesFile));

const read = (path: string) =>
  Effect.tryPromise({
    try: () =>
      NodeFS.readFile(path, "utf8").catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      }),
    catch: (error) =>
      new KnownMachinesUnavailable({
        path,
        reason: error instanceof Error ? `${error.message}.` : String(error),
      }),
  }).pipe(
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed<KnownMachinesFile>({ version: 1, machines: [] })
        : decodeFile(text).pipe(
            Effect.mapError(
              () => new KnownMachinesUnavailable({ path, reason: "it isn't a list of machines." }),
            ),
          ),
    ),
  );

/** Writes the file 0600 into its folder, made 0700. */
const write = (path: string, contents: KnownMachinesFile) =>
  Effect.tryPromise({
    try: async () => {
      const folder = NodePath.dirname(path);
      await NodeFS.mkdir(folder, { recursive: true, mode: 0o700 });
      await NodeFS.chmod(folder, 0o700);
      const temporary = `${path}.${process.pid}.tmp`;
      await NodeFS.rm(temporary, { force: true });
      await NodeFS.writeFile(temporary, `${JSON.stringify(contents, null, 2)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      await NodeFS.rename(temporary, path);
    },
    catch: (error) =>
      new KnownMachinesUnavailable({
        path,
        reason: error instanceof Error ? `${error.message}.` : String(error),
      }),
  });

const has = (machine: KnownMachine, url: string) =>
  addressesOf(machine).some((address) => address.url === url);

/** The machine saved as `target`, by its alias or by any of its addresses. */
export const find = (path: string, target: string) =>
  Effect.gen(function* () {
    const { machines } = yield* read(path);
    const byAlias = machines.find((machine) => machine.alias === target);
    if (byAlias !== undefined) return byAlias;
    if (Schema.is(Alias)(target)) return yield* new MachineNotKnown({ target });
    const url = yield* urlOf(target);
    const byUrl = machines.find((machine) => has(machine, url));
    if (byUrl === undefined) return yield* new MachineNotKnown({ target });
    return byUrl;
  });

/** Every machine this home paired with. */
export const all = (path: string) => Effect.map(read(path), ({ machines }) => machines);

/**
 * Saves `machine` in place of the record with its key, and takes its
 * addresses from every other record, so no address finds two machines. A
 * record left with no address goes. Gives the other aliases that went.
 */
export const save = (path: string, machine: KnownMachine) =>
  Effect.gen(function* () {
    const { machines } = yield* read(path);
    const urls = new Set(addressesOf(machine).map((address) => address.url));
    const others = machines.flatMap((other) => {
      if (other.id === machine.id) return [];
      const left = addressesOf(other).filter((address) => !urls.has(address.url));
      return left.length === 0
        ? []
        : [left.length === addressesOf(other).length ? other : withAddresses(other, left)];
    });
    const gone = machines.filter(
      (other) =>
        other.alias !== machine.alias && !others.some((kept) => kept.alias === other.alias),
    );
    if (others.some((other) => other.alias === machine.alias)) {
      return yield* new AliasTaken({ alias: machine.alias });
    }
    yield* write(path, { version: 1, machines: [...others, machine] });
    return gone.map((other) => other.alias);
  });
