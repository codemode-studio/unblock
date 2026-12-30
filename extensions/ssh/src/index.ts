import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type Caller, localPerson } from "@unblock/contracts/caller";
import { LinkName } from "@unblock/contracts/link";
import { InviteCode, LinkCode } from "@unblock/contracts/machine";
import {
  Collection,
  Command,
  DataDirectory,
  Extension,
  ExtensionPoint,
  Machine,
  Store,
  Stream,
} from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as EffectStream from "effect/Stream";

import * as Cloud from "./cloud.ts";
import * as Provider from "./provider.ts";
import * as Forward from "./forward.ts";
import * as Release from "./release.ts";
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
  provider: Schema.optional(Schema.String),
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
          reason: `Only a person at this machine can ${doing}: an agent, a paired device or a linked machine can't, since this uses local credentials.`,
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
    const { path: directory } = yield* DataDirectory;
    const providers = ExtensionPoint.contributions(Provider.point).pipe(
      Effect.provideContext(yield* Effect.context<Extension.Services>()),
    );
    const busy = new Set<string>();
    const forwards = new Map<
      string,
      { scope: Scope.Closeable; provider: string | undefined; instance: string | undefined }
    >();
    const changing = new Map<string, string>();
    const signingOut = new Set<string>();

    const save = (record: HostRecord) => Effect.orDie(hosts.put(record));
    const now = Effect.sync(() => Date.now());

    const mark = (host: Ssh.Host, change: (record: HostRecord) => HostRecord) =>
      Effect.gen(function* () {
        const current = Option.getOrUndefined(yield* Effect.orDie(hosts.get(host)));
        if (current !== undefined) yield* save({ ...change(current), updatedAt: yield* now });
      });

    /**
     * Starts the kernel there for a dial that found it down. The record says it is starting, then
     * that it answers or why it couldn't. A dial that waits longer than a machine is given to answer
     * fails, and the next one reaches the kernel this started.
     */
    const wake = (host: Ssh.Host, target: Ssh.Target) =>
      Effect.gen(function* () {
        yield* mark(host, ({ problem: _problem, ...current }) => ({ ...current, step: "start" }));
        yield* Remote.ensure(target).pipe(
          Effect.tapError((failure) =>
            mark(host, ({ step: _step, ...current }) => ({
              ...current,
              problem: { step: "start", message: said(failure) },
            })),
          ),
        );
        yield* mark(host, ({ step: _step, ...current }) => current);
      });

    const stopForward = (host: string) =>
      Effect.gen(function* () {
        const current = forwards.get(host);
        if (current === undefined) return;
        forwards.delete(host);
        yield* Scope.close(current.scope, Exit.void);
      });

    const startForward = (record: HostRecord, target: Ssh.Target) =>
      Effect.gen(function* () {
        yield* stopForward(record.host);
        if (record.localPort === undefined || record.remotePort === undefined) return;
        const scope = yield* Scope.make();
        const opened = yield* Forward.serve({
          host: target,
          port: record.localPort,
          remotePort: record.remotePort,
          wake: () => Effect.runPromise(wake(record.host, target)),
        }).pipe(Scope.provide(scope), Effect.exit);
        if (Exit.isFailure(opened)) {
          yield* Scope.close(scope, Exit.void);
          const reason = Option.match(Exit.findErrorOption(opened), {
            onNone: () => "Couldn't listen for it here.",
            onSome: said,
          });
          if (record.provider !== undefined) return yield* new Command.Failure({ reason });
          yield* save({
            ...record,
            problem: { step: "link", message: reason },
            updatedAt: yield* now,
          });
          return;
        }
        forwards.set(record.host, {
          scope,
          provider: record.provider,
          instance: typeof target === "string" ? undefined : target.endpoint.instance,
        });
        if (
          record.provider &&
          !(yield* providers).some((source) => source.extensionId === record.provider)
        ) {
          yield* stopForward(record.host);
          return yield* new Command.Failure({
            reason: "The cloud provider was disabled. Enable it and reconnect.",
          });
        }
      });

    yield* ExtensionPoint.watch(Provider.point).pipe(
      EffectStream.runForEach((sources) =>
        Effect.forEach(
          [...forwards],
          ([host, { provider }]) =>
            provider && !sources.some((source) => source.extensionId === provider)
              ? stopForward(host)
              : Effect.void,
          { discard: true },
        ),
      ),
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() =>
      Effect.forEach([...forwards.keys()], stopForward, { discard: true }),
    );
    for (const { step, ...found } of yield* Effect.orDie(hosts.query())) {
      const record: HostRecord =
        step === "remove"
          ? {
              ...found,
              problem: { step, message: "Unblock closed here before the removal ended." },
            }
          : { ...found, ...(step === undefined ? {} : { step }) };
      if (step === "remove") yield* save(record);
      if (!record.provider) yield* startForward(record, record.host).pipe(Effect.orDie);
    }

    const provision = (
      { host, level: requested, name }: typeof Provision.input.Type,
      caller: Caller,
      cloud?: { provider: string; target: Cloud.Target },
    ) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "set up another machine");
        const before = Option.getOrUndefined(yield* Effect.orDie(hosts.get(host)));
        if (busy.has(host) || (!cloud && changing.has(host))) {
          return yield* new Command.Failure({ reason: `${host} is already being set up.` });
        }
        if (before && before.provider !== cloud?.provider) {
          return yield* new Command.Failure({
            reason: "Use the original setup method for this machine.",
          });
        }
        busy.add(host);
        const target = cloud?.target ?? host;
        const { problem: _problem, change: _change, ...kept } = before ?? {};
        const started = yield* now;
        let record: HostRecord = {
          ...kept,
          host,
          ...(cloud ? { provider: cloud.provider } : {}),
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
          const found = yield* Remote.probe(target);
          const { commit, archive, sha256 } = yield* Release.of(ROOT);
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
            const sent = yield* Remote.send(target, commit, sha256, archive);
            installed = true;
            yield* finish(
              change === "update"
                ? `${found.commit.slice(0, 8)} → ${short}`
                : `${short} and Node ${sent.node} · ${size(sent.kb)}`,
              "start",
            );
          }
          yield* Remote.start(target, commit);
          const there = yield* Remote.ensure(target);
          if (cloud && before?.machine && before.machine !== there.machine) {
            return yield* new Command.Failure({
              reason:
                "The cloud machine identity changed. Check the selected resource before linking another machine.",
            });
          }
          const twin = (yield* Effect.orDie(hosts.query())).find(
            (each) => each.host !== host && each.machine === there.machine,
          );
          if (twin !== undefined) {
            return yield* new Command.Failure({
              reason: `${host} is the same machine as ${twin.host}, which is already set up from here. Use ${twin.host}.`,
            });
          }
          yield* Remote.claim(target, there.machine);
          yield* finish(`Listening on 127.0.0.1:${there.port} there`, "link");
          const localPort =
            record.machine === there.machine && record.localPort !== undefined
              ? record.localPort
              : yield* Forward.freePort;
          record = { ...record, machine: there.machine, commit, localPort, remotePort: there.port };
          yield* startForward(record, target);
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
            const code = yield* Remote.pair(target, level, machine.id);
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
      });

    yield* Command.handle(Provision, (input, caller) => provision(input, caller));

    yield* Command.handle(Cloud.Providers, (_, caller) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "list cloud providers");
        return {
          providers: (yield* providers).map(({ extensionId, descriptor, implementation }) => ({
            id: extensionId,
            ...descriptor,
            canStop: !!implementation.stop,
            canResume: !!implementation.resume,
          })),
        };
      }),
    );

    const providerFor = (id: string) =>
      Effect.gen(function* () {
        const found = (yield* providers).find((each) => each.extensionId === id);
        if (!found)
          return yield* new Command.Failure({
            reason: "Enable this cloud provider in Extensions first.",
          });
        return found.implementation;
      });

    const disconnectProvider = (provider: string) =>
      Effect.gen(function* () {
        for (const [host, forward] of forwards)
          if (forward.provider === provider) yield* stopForward(host);
      });

    yield* Command.handle(Cloud.Account, ({ provider, action, flow }, caller) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "manage a cloud account");
        const api = yield* providerFor(provider);
        const { account } = api;
        if (!account)
          return yield* new Command.Failure({ reason: "This provider doesn't support sign-in." });
        if (signingOut.has(provider))
          return yield* new Command.Failure({ reason: "Wait for sign-out to finish." });
        if (action === "signIn") return yield* account.signIn;
        if (action === "signOut") {
          if ([...changing.values()].includes(provider))
            return yield* new Command.Failure({
              reason: "Wait for the cloud machine operation to finish before signing out.",
            });
          signingOut.add(provider);
          yield* Effect.gen(function* () {
            yield* disconnectProvider(provider);
            const rows = yield* api.list().pipe(Effect.catch(() => Effect.succeed([])));
            const records = yield* Effect.orDie(hosts.query());
            const keys = records.filter((row) => row.provider === provider).map((row) => row.host);
            const cleaned = yield* Cloud.forget(directory, provider, keys, rows);
            yield* account.signOut;
            if (!cleaned)
              return yield* new Command.Failure({
                reason:
                  "Signed out, but couldn't remove all local SSH keys. Check the data folder.",
              });
          }).pipe(
            Effect.ensuring(Effect.sync(() => signingOut.delete(provider))),
            Effect.uninterruptible,
          );
        } else {
          if (!flow)
            return yield* new Command.Failure({
              reason: "Specify the sign-in to finish or cancel.",
            });
          yield* account[action](flow);
        }
        return {};
      }),
    );

    yield* Command.handle(Cloud.Resources, ({ provider }, caller) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "list cloud machines");
        const api = yield* providerFor(provider);
        const account = api.account ? yield* api.account.status : undefined;
        if (account && !account.signedIn) yield* disconnectProvider(provider);
        if (account && !account.canList) {
          const { error, ...status } = account;
          return { account: status, resources: [], ...(error ? { error } : {}) };
        }
        const atRequest = new Map(forwards);
        const listed = yield* Effect.match(api.list(), {
          onFailure: (failure) => ({ failure }),
          onSuccess: (rows) => ({ rows }),
        });
        if ("failure" in listed) {
          if (!account) return yield* listed.failure;
          return { account, resources: [], error: listed.failure.reason };
        }
        const { rows } = listed;
        for (const row of rows) {
          const host = Cloud.alias({ provider, resource: row.id });
          const current = forwards.get(host);
          if (
            current &&
            current === atRequest.get(host) &&
            !changing.has(host) &&
            (row.state !== "running" || current.instance !== row.instance)
          ) {
            yield* stopForward(host);
          }
        }
        return {
          ...(account ? { account } : {}),
          resources: rows.map(({ id, name, state, canStop }) => {
            const host = Cloud.alias({ provider, resource: id });
            return { id, name, state, canStop, host, connected: forwards.has(host) };
          }),
        };
      }),
    );

    yield* Command.handle(Cloud.Control, ({ provider, resource, action }, caller) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "manage a cloud machine");
        const api = yield* providerFor(provider);
        const host = Cloud.alias({ provider, resource });
        if (signingOut.has(provider) || changing.has(host) || busy.has(host))
          return yield* new Command.Failure({
            reason: "Wait for the current cloud machine operation to finish.",
          });
        changing.set(host, provider);
        return yield* Effect.gen(function* () {
          const record = Option.getOrUndefined(yield* Effect.orDie(hosts.get(host)));
          if (record && record.provider !== provider)
            return yield* new Command.Failure({
              reason: "This host is already in use by another setup.",
            });
          if (action === "connect") {
            yield* stopForward(host);
            const target = yield* Cloud.target(directory, host, (key) =>
              api.authorize(resource, key),
            ).pipe(
              Effect.onError(() => (record ? Effect.void : Cloud.removeKeys(directory, host))),
            );
            yield* provision(
              { host, name: record?.name ?? nameFor(provider + "-" + resource) },
              caller,
              { provider, target },
            ).pipe(
              Effect.onExit((exit) => (Exit.isFailure(exit) ? stopForward(host) : Effect.void)),
            );
          } else if (action === "disconnect") {
            yield* stopForward(host);
          } else {
            const change = api[action];
            if (!change)
              return yield* new Command.Failure({
                reason: "This provider doesn't support that operation.",
              });
            yield* change(resource);
            if (action === "stop") yield* stopForward(host);
          }
          return { host };
        }).pipe(Effect.ensuring(Effect.sync(() => changing.delete(host))));
      }),
    );

    yield* Command.handle(Remove, ({ host, data }, caller) =>
      Effect.gen(function* () {
        yield* personOnly(caller, "remove a machine set up over SSH");
        const record = Option.getOrUndefined(yield* Effect.orDie(hosts.get(host)));
        if (record === undefined) {
          return yield* new Command.Failure({ reason: `${host} wasn't set up from this machine.` });
        }
        if (record.provider)
          return yield* new Command.Failure({
            reason: "Disconnect this machine in cloud setup, then unlink it in Machines.",
          });
        if (busy.has(host) || changing.has(host)) {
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
        const { step: _step, problem: _problem, ...kept } = record;
        busy.add(host);
        return yield* Effect.gen(function* () {
          yield* save({ ...kept, step: "remove", updatedAt: yield* now });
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
          if (linked !== undefined) {
            const key: string = linked.machine;
            const back = (yield* machine.devices).find(
              (each) => each.kind === "link" && each.id === key,
            );
            if (back !== undefined) {
              yield* machine
                .forget(back.id, caller)
                .pipe(Effect.catchTag("DeviceNotFound", () => Effect.void));
            }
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
                ...kept,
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
