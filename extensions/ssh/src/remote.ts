import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as Ssh from "./ssh.ts";

/** The script that does each step there. It prints one JSON line per step. */
const SCRIPT = new URL("../remote/provision.sh", import.meta.url);

const ROOT = 'd="${XDG_DATA_HOME:-$HOME/.local/share}/unblock/provisioned"';
const WORD = /^[A-Za-z0-9:._-]+$/;

/**
 * One `sh -c '…'` for the login shell there, whatever it is: single quotes keep
 * the words literal in sh, bash, zsh, fish and csh alike.
 */
const remote = (body: string) => `sh -c '${ROOT}; ${body}'`;

const step = (host: Ssh.Target, words: ReadonlyArray<string>, stdin?: Uint8Array) =>
  Effect.gen(function* () {
    for (const word of words) {
      if (!WORD.test(word)) return yield* Effect.die(new Error(`Unsafe step word: ${word}`));
    }
    const ran = yield* Ssh.run(
      host,
      remote(
        `[ -f "$d/provision.sh" ] || { echo "refused missing has no Unblock installed by a setup. Run the setup again." >&2; exit 3; }; exec sh "$d/provision.sh" ${words.join(" ")}`,
      ),
      stdin,
    );
    return ran.stdout;
  });

const lastJson = (stdout: string) => stdout.trim().split("\n").at(-1) ?? "";

export const Probe = Schema.Struct({
  system: Schema.String,
  platform: Schema.String,
  musl: Schema.Boolean,
  missing: Schema.String,
  freeKb: Schema.Number,
  neededKb: Schema.Number,
  state: Schema.Literals(["absent", "installed", "foreign"]),
  commit: Schema.String,
  kernel: Schema.Boolean,
});
export type Probe = typeof Probe.Type;

const decodeProbe = Schema.decodeUnknownEffect(Schema.fromJsonString(Probe));

const refused = (host: Ssh.Target, reason: string, message: string) =>
  new Ssh.SshFailed({ host: Ssh.label(host), problem: "refused", reason, message });

/** Puts this version of the script there. */
export const upload = (host: Ssh.Target) =>
  Ssh.run(
    host,
    remote(
      'mkdir -p "$d" && cat > "$d/provision.sh.new" && mv "$d/provision.sh.new" "$d/provision.sh"',
    ),
    NodeFS.readFileSync(SCRIPT),
  );

/** Puts this version of the script there, then reads what the machine is and holds. */
export const probe = (host: Ssh.Target) =>
  Effect.gen(function* () {
    yield* upload(host);
    const found = yield* decodeProbe(lastJson(yield* step(host, ["probe"]))).pipe(
      Effect.mapError(() =>
        refused(
          host,
          "old-shell",
          `${Ssh.label(host)} answered the check in a way this can't read.`,
        ),
      ),
    );
    const leave = (failure: Ssh.SshFailed) =>
      found.state === "absent"
        ? Ssh.run(
            host,
            remote('rm -f "$d/provision.sh"; rmdir "$d" "${d%/*}" 2>/dev/null; true'),
          ).pipe(Effect.ignore, Effect.andThen(Effect.fail(failure)))
        : Effect.fail(failure);
    if (found.platform === "") {
      return yield* leave(
        refused(
          host,
          "platform",
          found.musl
            ? `${Ssh.label(host)} runs ${found.system} with musl. Unblock needs glibc on Linux.`
            : `${Ssh.label(host)} runs ${found.system}. Unblock runs on Linux and macOS, x64 or arm64.`,
        ),
      );
    }
    if (found.missing !== "") {
      return yield* leave(
        refused(
          host,
          "tools",
          `${Ssh.label(host)} lacks ${found.missing.split(" ").join(", ")}. Install ${found.missing.split(" ").length === 1 ? "it" : "them"} there, then try again.`,
        ),
      );
    }
    if (found.state === "foreign") {
      return yield* refused(
        host,
        "foreign",
        `${Ssh.label(host)} already has an Unblock in ~/.un that this didn't install. Link to it with Share there instead, or move ~/.un aside there and try again.`,
      );
    }
    return found;
  });

const Received = Schema.Struct({ node: Schema.String, kb: Schema.Number });
const decodeReceived = Schema.decodeUnknownEffect(Schema.fromJsonString(Received));

/** Sends a release there and installs it beside the one in use: which Node runs it, and the space it all takes. */
export const send = (host: Ssh.Target, commit: string, sha256: string, archive: Uint8Array) =>
  Effect.flatMap(step(host, ["receive", commit, sha256], archive), (stdout) =>
    decodeReceived(lastJson(stdout)).pipe(
      Effect.mapError(() =>
        refused(
          host,
          "receive",
          `${Ssh.label(host)} answered the install in a way this can't read.`,
        ),
      ),
    ),
  );

export const start = (host: Ssh.Target, commit: string) => step(host, ["start", commit]);

const Status = Schema.Struct({
  machine: Schema.String,
  listen: Schema.Union([
    Schema.Struct({ _tag: Schema.Literal("Listening"), url: Schema.String }),
    Schema.Struct({ _tag: Schema.String }),
  ]),
});
const decodeStatus = Schema.decodeUnknownEffect(Schema.fromJsonString(Status));

/** Starts the kernel there when it is down and says which key and loopback port it has. */
export const ensure = (host: Ssh.Target) =>
  Effect.gen(function* () {
    const stdout = yield* step(host, ["ensure"]);
    const status = yield* decodeStatus(stdout.trim()).pipe(
      Effect.mapError(() =>
        refused(
          host,
          "status",
          `The kernel on ${Ssh.label(host)} answered in a way this can't read.`,
        ),
      ),
    );
    const port =
      "url" in status.listen
        ? /^ws:\/\/127\.0\.0\.1:(\d+)\/ws$/.exec(status.listen.url)?.[1]
        : undefined;
    if (port === undefined) {
      return yield* refused(
        host,
        "listen",
        `The kernel on ${Ssh.label(host)} isn't listening on 127.0.0.1, so this machine can't reach it through SSH.`,
      );
    }
    return { machine: status.machine, port: Number(port) };
  });

const Pairing = Schema.Struct({ code: Schema.String });
const decodePairing = Schema.decodeUnknownEffect(Schema.fromJsonString(Pairing));

/** A link code there that only `device` can redeem. It travels only on SSH's output. */
export const pair = (host: Ssh.Target, level: string, device: string) =>
  Effect.flatMap(step(host, ["pair", level, device]), (stdout) =>
    decodePairing(stdout.trim()).pipe(
      Effect.map(({ code }) => code),
      Effect.mapError(() =>
        refused(host, "pair", `The kernel on ${Ssh.label(host)} didn't give a link code.`),
      ),
    ),
  );

/** Notes there which kernel this install runs, for a later removal to check. */
export const claim = (host: Ssh.Target, machine: string) => step(host, ["claim", machine]);

const Owner = Schema.Struct({ machine: Schema.String });
const decodeOwner = Schema.decodeUnknownEffect(Schema.fromJsonString(Owner));

/** Which kernel the install there runs, as its setup recorded it, without starting it: "none" before it had one. */
export const owner = (host: Ssh.Target) =>
  Effect.flatMap(step(host, ["owner"]), (stdout) =>
    decodeOwner(lastJson(stdout)).pipe(
      Effect.map(({ machine }) => machine),
      Effect.mapError(() =>
        refused(host, "owner", `${Ssh.label(host)} answered in a way this can't read.`),
      ),
    ),
  );

/** Removes what the setup installed there when it runs `machine` ("none" before it had one). */
export const remove = (host: Ssh.Target, machine: string, data: boolean) =>
  step(host, data ? ["remove", machine, "data"] : ["remove", machine]);
