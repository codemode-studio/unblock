import { spawn } from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { localPerson } from "@unblock/contracts/caller";
import { LinkName } from "@unblock/contracts/link";
import { InviteCode, LinkCode } from "@unblock/contracts/machine";
import { Collection, Command, Extension, Machine, Store, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as EffectStream from "effect/Stream";

import * as Forward from "./forward.ts";
import * as Remote from "./remote.ts";
import * as Ssh from "./ssh.ts";

/** The levels a link can carry: `auto` pairs clients only. */
const LinkLevel = Schema.Literals([
  "read-only",
  "approval-required",
  "auto-accept-edits",
  "full-access",
]);

const StepName = Schema.Literals(["check", "send", "start", "link", "remove"]);

/** One step of the latest setup: when it ran and what it found. */
const StepRun = Schema.Struct({
  step: StepName,
  startedAt: Schema.Int,
  endedAt: Schema.optional(Schema.Int),
  fact: Schema.optional(Schema.String),
  /** The step had nothing to do, such as sending a release that is already there. */
  skipped: Schema.optional(Schema.Boolean),
});
type StepRun = typeof StepRun.Type;

export const HostRecord = Schema.Struct({
  host: Ssh.Host,
  /** The link's name here. */
  name: LinkName,
  level: LinkLevel,
  /** The kernel there, once it answered. */
  machine: Schema.optional(Schema.String),
  /** The release running there. */
  commit: Schema.optional(Schema.String),
  /** Where this machine reaches it: 127.0.0.1:localPort here, carried to 127.0.0.1:remotePort there. */
  localPort: Schema.optional(Schema.Int),
  remotePort: Schema.optional(Schema.Int),
  /** The step in progress. */
  step: Schema.optional(StepName),
  /** The latest setup's steps, in order. */
  run: Schema.optional(Schema.Array(StepRun)),
  /** What the latest setup did: a first install, an update from another release, or nothing to send. */
  change: Schema.optional(Schema.Literals(["fresh", "update", "current"])),
  /** Why the last setup or removal stopped, and at which step. */
  problem: Schema.optional(
    Schema.Struct({
      step: StepName,
      message: Schema.String,
      /** What the other machine refused, such as "platform" when Unblock can't run there at all. */
      reason: Schema.optional(Schema.String),
    }),
  ),
  updatedAt: Schema.Int,
});
export type HostRecord = typeof HostRecord.Type;

const Hosts = Collection.make("hosts", { schema: HostRecord, key: "host" });

const Provision = Command.make("ssh.provision", {
  title: "Set up a machine over SSH",
  description:
    "Installs this machine's Unblock on host through your own ssh, starts its kernel, and links this machine to it. Unless you specify a level, new links get full access and existing links keep their access. Only a person at this machine can set one up.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({
    host: Ssh.Host,
    level: Schema.optional(LinkLevel),
    name: Schema.optional(LinkName),
  }),
  output: Schema.Struct({
    host: Ssh.Host,
    link: LinkName,
    machine: Schema.String,
    level: LinkLevel,
    commit: Schema.String,
    installed: Schema.Boolean,
    linked: Schema.Boolean,
  }),
});

const Remove = Command.make("ssh.remove", {
  title: "Remove a machine set up over SSH",
  description:
    "Unlinks host, stops the kernel this set up there and deletes what it installed. Its threads and settings there stay unless data is true. Only a person at this machine can remove one.",
  access: "admin",
  expose: ["palette", "cli"],
  input: Schema.Struct({ host: Ssh.Host, data: Schema.optional(Schema.Boolean) }),
  output: Schema.Struct({ host: Ssh.Host, data: Schema.Boolean }),
});

const HostsStream = Stream.make("ssh.hosts", {
  title: "Machines set up over SSH",
  description: "Each one with its link, release and the step in progress or why it stopped.",
  input: Schema.Struct({}),
  item: Collection.Change(HostRecord),
  access: "read",
});

const ROOT = NodePath.resolve(import.meta.dirname, "../../..");

const run = (command: string, args: ReadonlyArray<string>) =>
  Effect.callback<Buffer, Command.Failure>((resume) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    const out: Array<Buffer> = [];
    let said = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-1024);
    });
    child.on("error", (error) =>
      resume(
        Effect.fail(new Command.Failure({ reason: `Couldn't run ${command}: ${error.message}` })),
      ),
    );
    child.on("close", (code) =>
      code === 0
        ? resume(Effect.succeed(Buffer.concat(out)))
        : resume(
            Effect.fail(
              new Command.Failure({
                reason: `This machine's Unblock at ${ROOT} must be a Git checkout to send it: ${said.trim()}`,
              }),
            ),
          ),
    );
  });

const cameAsDownload = NodeFS.existsSync(NodePath.join(ROOT, "release.json"));

/** The commit this kernel runs from, and the archive of it that goes there. */
const release = Effect.gen(function* () {
  const commit = (yield* run("git", ["rev-parse", "HEAD"])).toString("utf8").trim();
  const archive = yield* run("git", ["archive", "--format=tar.gz", commit]);
  const sha256 = NodeCrypto.createHash("sha256").update(archive).digest("hex");
  return { commit, archive: new Uint8Array(archive), sha256 };
});

const nameFor = (host: string) => {
  const slug = host
    .replace(/^.*@/, "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63);
  return Schema.is(LinkName)(slug) ? slug : "machine";
};

const personOnly = (caller: Parameters<typeof localPerson>[0], doing: string) =>
  localPerson(caller) && caller.thread === undefined
    ? Effect.void
    : Effect.fail(
        new Command.Failure({
          reason: `Only a person at this machine can ${doing}: an agent, a paired device or a linked machine can't, since it reaches another computer with your SSH keys.`,
        }),
      );

const said = (failure: { readonly message: string }) => failure.message;

/** Kilobytes as a person reads disk space. */
const size = (kb: number) =>
  kb >= 1024 * 1024
    ? `${(kb / 1024 / 1024).toFixed(kb >= 10 * 1024 * 1024 ? 0 : 1)} GB`
    : `${Math.round(kb / 1024)} MB`;

export default Extension.make({
  activate: Effect.gen(function* () {
    const machine = yield* Machine.Machine;
    const links = yield* Machine.Links;
    const hosts = yield* Store.collection(Hosts);
    const busy = new Set<string>();
    const forwards = new Map<string, Scope.Closeable>();

    const save = (record: HostRecord) => Effect.orDie(hosts.put(record));
    const now = Effect.sync(() => Date.now());

    /** Starts the kernel there for a dial that found it down, keeping why it couldn't. */
    /**
     * Starts the kernel there for a dial that found it down. The record says it is starting, then
     * that it answers or why it couldn't. A dial that waits longer than a machine is given to answer
     * fails, and the next one reaches the kernel this started.
     */
    const wake = (host: Ssh.Host) =>
      Effect.gen(function* () {
        const mark = (change: (record: HostRecord) => HostRecord) =>
          Effect.gen(function* () {
            const current = Option.getOrUndefined(yield* Effect.orDie(hosts.get(host)));
            if (current !== undefined) yield* save({ ...change(current), updatedAt: yield* now });
          });
        yield* mark(({ problem: _problem, ...current }) => ({ ...current, step: "start" }));
        yield* Remote.ensure(host).pipe(
          Effect.tapError((failure) =>
            mark(({ step: _step, ...current }) => ({
              ...current,
              problem: { step: "start", message: said(failure) },
            })),
          ),
        );
        yield* mark(({ step: _step, ...current }) => current);
      });

    const stopForward = (host: string) =>
      Effect.gen(function* () {
        const current = forwards.get(host);
        if (current === undefined) return;
        forwards.delete(host);
        yield* Scope.close(current, Exit.void);
      });

    const startForward = (record: HostRecord) =>
      Effect.gen(function* () {
        yield* stopForward(record.host);
        if (record.localPort === undefined || record.remotePort === undefined) return;
        const scope = yield* Scope.make();
        const opened = yield* Forward.serve({
          host: record.host,
          port: record.localPort,
          remotePort: record.remotePort,
          wake: () => Effect.runPromise(wake(record.host)),
        }).pipe(Scope.provide(scope), Effect.exit);
        if (Exit.isFailure(opened)) {
          yield* Scope.close(scope, Exit.void);
          const reason = Option.match(Exit.findErrorOption(opened), {
            onNone: () => "Couldn't listen for it here.",
            onSome: said,
          });
          yield* save({
            ...record,
            problem: { step: "link", message: reason },
            updatedAt: yield* now,
          });
          return;
        }
        forwards.set(record.host, scope);
      });

    yield* Effect.addFinalizer(() =>
      Effect.forEach([...forwards.keys()], stopForward, { discard: true }),
    );
    for (const record of yield* Effect.orDie(hosts.query())) {
      yield* startForward(record);
    }

    yield* Command.handle(Provision, ({ host, level: requested, name }, caller) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "set up another machine");
        if (cameAsDownload) {
          return yield* new Command.Failure({
            reason:
              "Unblock came to this machine as a download, which can’t set up another one over SSH yet. Install Unblock there, then link the two with a pairing link from Share.",
          });
        }
        if (busy.has(host)) {
          return yield* new Command.Failure({ reason: `${host} is already being set up.` });
        }
        busy.add(host);
        const before = Option.getOrUndefined(yield* Effect.orDie(hosts.get(host)));
        const { problem: _problem, change: _change, ...kept } = before ?? {};
        const started = yield* now;
        let record: HostRecord = {
          ...kept,
          host,
          name: name ?? before?.name ?? nameFor(host),
          level: requested ?? before?.level ?? "full-access",
          step: "check",
          run: [{ step: "check", startedAt: started }],
          updatedAt: started,
        };
        /** Ends the step in progress with what it found, and starts `step` when given. */
        const finish = (fact?: string, next?: StepRun["step"], skipped = false) =>
          Effect.gen(function* () {
            const at = yield* now;
            const steps = (record.run ?? []).map((each, index, all) =>
              index === all.length - 1 && each.endedAt === undefined
                ? {
                    ...each,
                    endedAt: at,
                    ...(fact === undefined ? {} : { fact }),
                    ...(skipped ? { skipped } : {}),
                  }
                : each,
            );
            const { step: _ended, ...rest } = record;
            record =
              next === undefined
                ? { ...rest, run: steps, updatedAt: at }
                : {
                    ...rest,
                    step: next,
                    run: [...steps, { step: next, startedAt: at }],
                    updatedAt: at,
                  };
            yield* save(record);
          });
        yield* save(record);
        return yield* Effect.gen(function* () {
          const found = yield* Remote.probe(host);
          const { commit, archive, sha256 } = yield* release;
          const short = commit.slice(0, 8);
          const change =
            found.commit === "" ? "fresh" : found.commit === commit ? "current" : "update";
          record = { ...record, change };
          yield* finish(
            change === "fresh"
              ? `${found.system} · ${size(found.freeKb)} free`
              : `${found.system} · has ${found.commit.slice(0, 8)}`,
            "send",
          );
          let installed = false;
          if (change === "current") {
            yield* finish(`Already on ${short}`, "start", true);
          } else {
            const sent = yield* Remote.send(host, commit, sha256, archive);
            installed = true;
            yield* finish(
              change === "update"
                ? `${found.commit.slice(0, 8)} → ${short}`
                : `${short} and Node ${sent.node} · ${size(sent.kb)}`,
              "start",
            );
          }
          yield* Remote.start(host, commit);
          const there = yield* Remote.ensure(host);
          const twin = (yield* Effect.orDie(hosts.query())).find(
            (each) => each.host !== host && each.machine === there.machine,
          );
          if (twin !== undefined) {
            return yield* new Command.Failure({
              reason: `${host} is the same machine as ${twin.host}, which is already set up from here. Use ${twin.host}.`,
            });
          }
          yield* Remote.claim(host, there.machine);
          yield* finish(`Listening on 127.0.0.1:${there.port} there`, "link");
          const localPort =
            record.machine === there.machine && record.localPort !== undefined
              ? record.localPort
              : yield* Forward.freePort;
          record = { ...record, machine: there.machine, commit, localPort, remotePort: there.port };
          yield* startForward(record);
          const url = `ws://127.0.0.1:${localPort}/ws`;
          const current = (yield* links.list).find((each) => each.machine === there.machine);
          const level = requested ?? current?.level ?? record.level;
          if (!Schema.is(LinkLevel)(level)) {
            return yield* new Command.Failure({
              reason: "Auto access is only available for devices.",
            });
          }
          record = { ...record, level };
          const reached =
            current !== undefined &&
            current.status !== "expired" &&
            current.level === level &&
            current.addresses.some((address) => address.url === url);
          if (!reached) {
            const code = yield* Remote.pair(host, level, machine.id);
            if (!Schema.is(LinkCode)(code) && !Schema.is(InviteCode)(code)) {
              return yield* new Command.Failure({
                reason: `The kernel on ${host} gave a code that can't link a machine.`,
              });
            }
            const others = (current?.addresses ?? []).filter(
              (address) => address.route !== "ssh" && address.url !== url,
            );
            yield* links.link({
              candidates: [
                ...others.map((address) => ({ url: address.url, route: address.route })),
                { url, route: "ssh" },
              ],
              code,
              name: current?.name ?? record.name,
              as: NodeOS.hostname().toLowerCase().slice(0, 63) || "machine",
              by: caller,
            });
          }
          const linkName = current?.name ?? record.name;
          record = { ...record, name: linkName };
          yield* finish();
          return {
            host,
            link: linkName,
            machine: there.machine,
            level,
            commit,
            installed,
            linked: !reached,
          };
        }).pipe(
          Effect.catch((failure) =>
            Effect.gen(function* () {
              const message = said(failure);
              const stopped = record.step ?? "check";
              yield* finish();
              const reason = failure._tag === "SshFailed" ? failure.reason : undefined;
              yield* save({
                ...record,
                problem: { step: stopped, message, ...(reason === undefined ? {} : { reason }) },
              });
              return yield* new Command.Failure({ reason: message });
            }),
          ),
          Effect.ensuring(Effect.sync(() => busy.delete(host))),
        );
      }),
    );

    yield* Command.handle(Remove, ({ host, data }, caller) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "remove a machine set up over SSH");
        const record = Option.getOrUndefined(yield* Effect.orDie(hosts.get(host)));
        if (record === undefined) {
          return yield* new Command.Failure({ reason: `${host} wasn't set up from this machine.` });
        }
        if (busy.has(host)) {
          return yield* new Command.Failure({
            reason: `${host} is being set up. Wait for it to end.`,
          });
        }
        const twin =
          record.machine !== undefined &&
          (yield* Effect.orDie(hosts.query())).some(
            (each) => each.host !== host && each.machine === record.machine,
          );
        if (twin) {
          yield* Effect.orDie(hosts.delete(host));
          return { host, data: false };
        }
        const sent =
          record.machine !== undefined || (record.run ?? []).some((each) => each.step === "send");
        const forget = Effect.as(Effect.orDie(hosts.delete(host)), { host, data: false });
        busy.add(host);
        return yield* Effect.gen(function* () {
          const answered = yield* Remote.upload(host).pipe(
            Effect.as(true),
            Effect.catch((failure) => (sent ? Effect.fail(failure) : Effect.succeed(false))),
          );
          if (!answered) return yield* forget;
          const expected = record.machine ?? "none";
          const claimed = yield* Remote.owner(host);
          if (claimed !== expected) {
            const others = yield* Effect.orDie(hosts.query());
            if (record.machine === undefined && others.some((each) => each.machine === claimed)) {
              return yield* forget;
            }
            return yield* new Command.Failure({
              reason: `${host} now reaches another machine than the one set up from here, so nothing was removed. Point ${host} back at it, or forget it here with machines.unlink.`,
            });
          }
          const linked = (yield* links.list).find((each) => each.machine === record.machine);
          if (record.machine !== undefined && linked !== undefined) {
            yield* links.unlink(linked.name, caller);
          }
          yield* Remote.remove(host, expected, data === true);
          yield* stopForward(host);
          yield* Ssh.closeShared(host);
          yield* Effect.orDie(hosts.delete(host));
          return { host, data: data === true && expected !== "none" };
        }).pipe(
          Effect.catch((failure) =>
            Effect.gen(function* () {
              yield* save({
                ...record,
                problem: { step: "remove", message: said(failure) },
                updatedAt: yield* now,
              });
              return yield* new Command.Failure({
                reason: `${said(failure)} Nothing more was removed; run ssh.remove again when ${host} answers.`,
              });
            }),
          ),
          Effect.ensuring(Effect.sync(() => busy.delete(host))),
        );
      }),
    );

    yield* Stream.handle(HostsStream, (_, { after }) =>
      hosts.watch(after === undefined ? {} : { after }).pipe(EffectStream.orDie),
    );
  }),
});
