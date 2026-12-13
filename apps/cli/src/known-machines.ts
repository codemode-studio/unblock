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
  machine.addresses ?? [{ url: machine.url, route: "direct", order: 0 }];

const distinct = (addresses: ReadonlyArray<SavedAddress>) =>
  addresses.filter(
    (address, index) => addresses.findIndex((other) => other.url === address.url) === index,
  );

/** `machine` keeping only `addresses`, in order, its `url` the first or empty when none is left. */
export const withAddresses = (
  machine: KnownMachine,
  addresses: ReadonlyArray<SavedAddress>,
): KnownMachine => {
  const kept = distinct(addresses);
  return { ...machine, url: kept[0]?.url ?? "", addresses: kept };
};

/** The most addresses one machine keeps. */
export const MAX_ADDRESSES = 8;

/**
 * `url` as an address is saved, `ws://host:port/ws` or `wss://host:port/ws`,
 * or undefined when it has user info, another path, a query or a fragment.
 */
export const savedForm = (url: string) => {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  if (
    (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") ||
    parsed.hostname === "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/ws" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    /[?#@]/.test(url)
  ) {
    return undefined;
  }
  return parsed.href;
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
 * Saves the machine with key `machine.id`, reached at `reached`, with the
 * addresses it `listed` for itself, in place of its own record. Only
 * `reached`, where its key was just proven, is taken from another record; a
 * listed address another record holds is left there, and so is every other
 * record, even one left with no address. An alias another key holds is
 * refused, unless that record has `reached`, where the machine was re-paired
 * under the same alias. Gives the aliases this save replaced.
 */
export const save = (
  path: string,
  machine: Pick<KnownMachine, "alias" | "id" | "level" | "pairedAt">,
  reached: SavedAddress,
  listed: ReadonlyArray<SavedAddress>,
) =>
  Effect.gen(function* () {
    const { machines } = yield* read(path);
    const holder = machines.find(
      (other) => other.alias === machine.alias && other.id !== machine.id,
    );
    if (holder !== undefined && !has(holder, reached.url)) {
      return yield* new AliasTaken({ alias: machine.alias });
    }
    const own = machines.find((other) => other.id === machine.id);
    const others = machines.filter((other) => other.id !== machine.id && other !== holder);
    const taken = new Set(
      others.flatMap((other) => addressesOf(other).map((address) => address.url)),
    );
    const usable = listed.flatMap((address) => {
      const url = savedForm(address.url);
      return url === undefined || taken.has(url) ? [] : [{ ...address, url }];
    });
    const ordered = usable.some((address) => address.url === reached.url)
      ? usable
      : [reached, ...usable];
    const unique = distinct(ordered);
    const first = unique.slice(0, MAX_ADDRESSES);
    const kept = first.some((address) => address.url === reached.url)
      ? first
      : [...unique.slice(0, MAX_ADDRESSES - 1), reached];
    yield* write(path, {
      version: 1,
      machines: [
        ...others.map((other) =>
          has(other, reached.url)
            ? withAddresses(
                other,
                addressesOf(other).filter((address) => address.url !== reached.url),
              )
            : other,
        ),
        withAddresses({ ...machine, url: "" }, kept),
      ],
    });
    return [
      ...(holder === undefined ? [] : [holder.alias]),
      ...(own !== undefined && own.alias !== machine.alias ? [own.alias] : []),
    ];
  });

/** Stops saving `urls` for the machine with key `id`, where another machine answers now. */
export const drop = (path: string, id: string, urls: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const { machines } = yield* read(path);
    yield* write(path, {
      version: 1,
      machines: machines.map((machine) =>
        machine.id === id
          ? withAddresses(
              machine,
              addressesOf(machine).filter((address) => !urls.has(address.url)),
            )
          : machine,
      ),
    });
  });
