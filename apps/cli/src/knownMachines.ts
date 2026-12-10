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

export const KnownMachine = Schema.Struct({
  alias: Alias,
  /** The key the machine proved when this device paired, its pin from then on. */
  id: MachineId,
  url: Schema.String,
  level: AccessLevel,
  pairedAt: Schema.Int,
});
export type KnownMachine = typeof KnownMachine.Type;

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

/** The machine saved as `target`, by its alias or by its address. */
export const find = (path: string, target: string) =>
  Effect.gen(function* () {
    const { machines } = yield* read(path);
    const byAlias = machines.find((machine) => machine.alias === target);
    if (byAlias !== undefined) return byAlias;
    if (Schema.is(Alias)(target)) return yield* new MachineNotKnown({ target });
    const url = yield* urlOf(target);
    const byUrl = machines.find((machine) => machine.url === url);
    if (byUrl === undefined) return yield* new MachineNotKnown({ target });
    return byUrl;
  });

/** The alias this home already uses for the machine with key `id`, if any. */
export const aliasOf = (path: string, id: KnownMachine["id"]) =>
  Effect.map(read(path), ({ machines }) => machines.find((other) => other.id === id)?.alias);

/**
 * Saves `machine` in place of any record of the same machine or address, so
 * neither can be found twice, and gives the other aliases it replaced.
 */
export const save = (path: string, machine: KnownMachine) =>
  Effect.gen(function* () {
    const { machines } = yield* read(path);
    const same = (other: KnownMachine) => other.id === machine.id || other.url === machine.url;
    if (machines.some((other) => other.alias === machine.alias && !same(other))) {
      return yield* new AliasTaken({ alias: machine.alias });
    }
    yield* write(path, {
      version: 1,
      machines: [...machines.filter((other) => !same(other)), machine],
    });
    return machines
      .filter((other) => same(other) && other.alias !== machine.alias)
      .map((other) => other.alias);
  });
