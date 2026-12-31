import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { localPerson } from "@unblock/contracts/caller";
import { Command, Extension, Extensions, KernelHome, Machine, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Everywhere from "./everything.ts";
import { metered } from "./metered.ts";
import { Checked, Everything, Progress, Shipped, State, Track } from "./model.ts";

const inThisCopy = (file: string) =>
  NodeURL.fileURLToPath(new URL(`../../../${file}`, import.meta.url));
/** Held by pacman until every file of an upgrade is in place. */
const PACMAN_LOCK = "/var/lib/pacman/db.lck";
const readHere = (file: string) => {
  try {
    return NodeFS.readFileSync(inThisCopy(file), "utf8");
  } catch {
    return undefined;
  }
};
const TRACK = "settings.updateTrack";

/** Where `extensions/ssh` puts the copy it sends to another machine. */
const PROVISIONED = "/unblock/provisioned/";
const HOUR = 60 * 60 * 1000;

const Check = Command.make("updater.check", {
  title: "Check for updates",
  description:
    "Answers the running version and the newest release on the update track, or for a copy from a system package the version its package manager installed since.",
  access: "read",
  expose: ["palette", "cli", "link"],
  input: Schema.Struct({}),
  output: State,
});

const Prepare = Command.make("updater.prepare", {
  title: "Download the update",
  description:
    "Downloads the newest release on the update track beside the running version, or builds it there from a checkout, in the background. updater.state follows its steps.",
  access: "admin",
  expose: ["cli", "link"],
  input: Schema.Struct({}),
  output: State,
});

const Restart = Command.make("updater.restart", {
  title: "Restart to update",
  description:
    "Stops the kernel, switches to the prepared release and starts it, going back to the running version when it does not start. The desktop opens again when it was open, or as window says.",
  access: "admin",
  expose: ["cli", "link"],
  input: Schema.Struct({ window: Schema.optional(Schema.Boolean) }),
  output: State,
});

const CheckMachines = Command.make("updater.checkMachines", {
  title: "Check every machine for updates",
  description: "Checks this machine and the linked ones, and answers what each would update to.",
  access: "read",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Everything,
});

const Update = Command.make("updater.update", {
  title: "Update every machine",
  description:
    "Downloads the update on each linked machine that has one and restarts it, then restarts this one after a countdown that updater.dismiss stops. With only, updates just those linked machines. updater.machines follows it.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({ only: Schema.optional(Schema.Array(Schema.String)) }),
  output: Everything,
});

const Dismiss = Command.make("updater.dismiss", {
  title: "Restart later",
  description:
    "Stops the countdown before this machine restarts, leaving its update ready, and clears how the last update of every machine went.",
  access: "admin",
  expose: ["cli"],
  input: Schema.Struct({}),
  output: Everything,
});

const Changes = Stream.make("updater.state", {
  title: "Update state",
  description:
    "The running version, the newest release on the update track and the update's progress.",
  /** `window` says a desktop window follows it, which closes for a restart and opens after it. */
  input: Schema.Struct({ window: Schema.optional(Schema.Boolean) }),
  item: State,
  access: "read",
});

const Machines = Stream.make("updater.machines", {
  title: "Updates on every machine",
  description:
    "The linked machines with what each would update to, and the progress of updating them all.",
  input: Schema.Struct({}),
  item: Everything,
  access: "read",
});

const decodeChecked = Schema.decodeUnknownEffect(Schema.fromJsonString(Checked));
const decodeProgress = Schema.decodeUnknownOption(Schema.fromJsonString(Progress));
/** What this copy's files are now, which a package manager changes under a running kernel. */
const shippedHere = () =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(Shipped))(readHere("release.json")),
  );
const decodeTrack = Schema.decodeUnknownOption(Track);

const refuse = (reason: string) => new Command.Failure({ reason });

const spaceOf = (directory: string | undefined) =>
  directory === undefined ? undefined : NodePath.basename(NodePath.dirname(directory));

const settledFrom = ({
  track,
  current,
  available,
  notes,
  olderReleases,
  failed,
  package: owner,
}: State): State => ({
  phase: owner === undefined ? "idle" : "ready",
  track,
  ...(owner && { package: owner }),
  ...(current && { current }),
  ...(available && { available }),
  ...(notes && { notes }),
  ...(olderReleases && { olderReleases }),
  ...(failed && { failed }),
});

const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";

const readLogLine = (logPath: string, offset: number) => {
  try {
    const fd = NodeFS.openSync(logPath, "r");
    try {
      const tail = Buffer.alloc(4096);
      const position = Math.max(offset, NodeFS.fstatSync(fd).size - tail.length);
      const count = NodeFS.readSync(fd, tail, 0, tail.length, position);
      return lastLine(tail.toString("utf8", 0, count));
    } finally {
      NodeFS.closeSync(fd);
    }
  } catch {
    return "";
  }
};

const watchRestart = (helper: NodeChildProcess.ChildProcess, logPath: string, offset: number) =>
  Effect.callback<string>((resume) => {
    const onError = (error: Error) => resume(Effect.succeed(error.message));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const fallback = signal
        ? `Restart interrupted by ${signal}.`
        : `Restart helper exited with code ${code} before the kernel stopped.`;
      resume(Effect.succeed(readLogLine(logPath, offset) || fallback));
    };
    helper.once("exit", onExit);
    helper.once("error", onError);
    return Effect.sync(() => {
      helper.off("exit", onExit);
      helper.off("error", onError);
    });
  });

const numbered = <A, E, R>(items: EffectStream.Stream<A, E, R>) =>
  items.pipe(
    EffectStream.zipWithIndex,
    EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
  );

export default Extension.make({
  activate: Effect.gen(function* () {
    const home = (yield* KernelHome).path;
    const extensions = yield* Extensions.Extensions;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Effect.scope;
    const space = spaceOf(extensions.sources.find(({ source }) => source === "space")?.directory);
    const running = shippedHere();
    const owner = readHere("packaged-as")?.trim() || undefined;
    // Another copy's variables reach this one when its kernel starts in that copy's terminal.
    const installed = (!owner && process.env.UNBLOCK_INSTALL) || undefined;
    const checkout = (!owner && process.env.UNBLOCK_STABLE_CHECKOUT) || undefined;
    const updated = owner
      ? { script: "scripts/packaged.ts", log: NodePath.join(home, "logs", "update.log") }
      : installed
        ? { script: "scripts/installed.ts", log: NodePath.join(installed, "update.log") }
        : checkout && { script: "scripts/stable.ts", log: `${checkout}.update.log` };
    const env = {
      UNBLOCK_HOME: home,
      ...(installed ? { UNBLOCK_INSTALL: installed } : { UNBLOCK_STABLE_DIR: checkout ?? "" }),
    };
    const busy = yield* Semaphore.make(1);

    const track = Effect.map(Setting.inspect(TRACK), ({ value }) =>
      Option.getOrElse(decodeTrack(value), (): Track => "stable"),
    ).pipe(
      Effect.orElseSucceed((): Track => "stable"),
      Effect.provideContext(yield* Effect.context<Extension.Services>()),
    );

    const state = yield* SubscriptionRef.make<State>(
      owner || !updated
        ? {
            phase: "unsupported",
            track: yield* track,
            ...(owner && { package: owner }),
            ...(running && { current: running }),
            reason: owner
              ? `Installed as the package ${owner}, which your package manager or AUR helper updates.`
              : inThisCopy("").includes(PROVISIONED)
                ? "Set up over SSH. Set it up again from Machines to update it."
                : running
                  ? "This copy came from a package manager, which updates it."
                  : "This kernel didn’t start from the stable checkout, so it can’t update itself. `vp run stable start` starts one that can.",
          }
        : { phase: "idle", track: yield* track, ...(running && { current: running }) },
    );
    const change = (edit: (current: State) => State) => SubscriptionRef.update(state, edit);

    const script = inThisCopy(updated ? updated.script : "");
    const run = (args: ReadonlyArray<string>, onLine: (line: string) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [script, ...args], {
            env,
            extendEnv: true,
            forceKillAfter: "5 seconds",
          }),
        );
        const [, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(
              EffectStream.decodeText(),
              EffectStream.splitLines,
              EffectStream.runForEach(onLine),
            ),
            handle.stderr.pipe(EffectStream.decodeText(), EffectStream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        if (Number(exitCode) !== 0) return yield* Effect.fail(lastLine(stderr) || "It stopped.");
      }).pipe(
        Effect.scoped,
        Effect.mapError((error) => (typeof error === "string" ? error : String(error))),
      );

    const settle = (output: string) =>
      Effect.gen(function* () {
        const { available, notes, olderReleases, prepared, ...checked } = yield* Effect.mapError(
          decodeChecked(output),
          () => "It answered nonsense.",
        );
        yield* change((before) => {
          const kept = before.available?.version === available?.version ? before : undefined;
          return {
            ...settledFrom({
              ...checked,
              phase: "idle",
              notes: notes ?? kept?.notes,
              olderReleases: olderReleases ?? kept?.olderReleases,
              ...(available && { available }),
            }),
            phase: prepared ? "ready" : "idle",
            ...(checked.error && { error: checked.error }),
          };
        });
      });

    const failWith = (error: string) => change((current) => ({ ...settledFrom(current), error }));

    const settled = Effect.map(
      SubscriptionRef.get(state),
      ({ phase }) => phase !== "unsupported" && phase !== "preparing" && phase !== "restarting",
    );

    const askNow = Effect.gen(function* () {
      let output = "";
      yield* run(["check", "--track", yield* track], (line) =>
        Effect.sync(() => {
          if (line.trim() !== "") output = line;
        }),
      );
      yield* settle(output);
    });
    const checkNow = Effect.gen(function* () {
      const chosen = yield* track;
      yield* change((current) => ({ ...settledFrom(current), phase: "checking", track: chosen }));
      yield* Effect.catch(askNow, failWith);
    });

    const asPackaged = yield* SubscriptionRef.get(state);
    /** Offers the restart once the package manager has put another version in place. */
    const lookHere = SubscriptionRef.update(state, (now): State => {
      const found = NodeFS.existsSync(PACMAN_LOCK) ? undefined : shippedHere();
      const known = now.available ?? running;
      if (!found || now.phase === "restarting" || found.version === known?.version) return now;
      if (found.version === running?.version) return asPackaged;
      const available = { ...found, tag: `v${found.version}` };
      return settledFrom({ ...asPackaged, available });
    });

    const whenSettled = (look: Effect.Effect<void>) =>
      owner ? lookHere : Effect.when(busy.withPermit(Effect.when(look, settled)), settled);
    const check = whenSettled(checkNow);

    const prepareNow = Effect.gen(function* () {
      let output = "";
      yield* run(["prepare", "--track", yield* track], (line) => {
        const progress = Option.getOrUndefined(decodeProgress(line));
        if (progress !== undefined) {
          return change(({ percent: _percent, ...current }) => ({ ...current, ...progress }));
        }
        return Effect.sync(() => {
          if (line.trim() !== "") output = line;
        });
      });
      yield* settle(output);
    }).pipe(Effect.mapError((error) => `Couldn’t prepare the update: ${error}`));
    const preparing = change((now) => ({ ...settledFrom(now), phase: "preparing", step: "fetch" }));

    const supported = Effect.gen(function* () {
      const current = yield* SubscriptionRef.get(state);
      if (current.phase === "unsupported") return yield* refuse(current.reason ?? "");
      return current;
    });

    yield* Command.handle(Check, () => Effect.andThen(check, SubscriptionRef.get(state)));

    const prepare = Effect.gen(function* () {
      const now = yield* SubscriptionRef.get(state);
      if (now.phase === "preparing") return now;
      const started = yield* busy.withPermit(
        Effect.gen(function* () {
          const current = yield* supported;
          if (current.phase === "ready") return false;
          if (current.phase !== "idle") {
            return yield* refuse("Unblock is restarting to update.");
          }
          if (current.available === undefined) {
            return yield* refuse("Unblock is up to date. Check for updates first.");
          }
          yield* preparing;
          return true;
        }),
      );
      if (started) {
        yield* Effect.forkIn(busy.withPermit(Effect.catch(prepareNow, failWith)), scope);
      }
      return yield* SubscriptionRef.get(state);
    });
    yield* Command.handle(Prepare, () => prepare);

    let windows = 0;
    const restart = (asked?: boolean) =>
      busy.withPermit(
        Effect.gen(function* () {
          const current = yield* supported;
          if (current.phase === "restarting") {
            return yield* refuse("Unblock is restarting to update.");
          }
          if (current.phase !== "ready") {
            return yield* refuse("No update is ready. Download one first.");
          }
          if (owner && NodeFS.existsSync(PACMAN_LOCK)) {
            return yield* refuse("pacman is still running. Restart when it is done.");
          }
          const window = asked ?? windows > 0;
          const logPath = updated ? updated.log : "";
          NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
          const log = NodeFS.openSync(logPath, "a", 0o600);
          const offset = NodeFS.fstatSync(log).size;
          let helper: NodeChildProcess.ChildProcess;
          try {
            helper = NodeChildProcess.spawn(
              process.execPath,
              [
                script,
                "switch",
                ...(window ? ["--window"] : []),
                ...(space === undefined ? [] : ["--space", space]),
              ],
              { detached: true, env: { ...process.env, ...env }, stdio: ["ignore", log, log] },
            );
          } finally {
            NodeFS.closeSync(log);
          }
          helper.unref();
          yield* Effect.forkIn(
            watchRestart(helper, logPath, offset).pipe(
              Effect.flatMap((reason) =>
                busy.withPermit(failWith(`Couldn’t restart to update: ${reason}`)),
              ),
            ),
            scope,
            { startImmediately: true },
          );
          yield* change((now) => ({ ...settledFrom(now), phase: "restarting", window }));
          return yield* SubscriptionRef.get(state);
        }),
      );
    yield* Command.handle(Restart, ({ window }) => restart(window));

    const opened = Effect.acquireRelease(
      Effect.sync(() => void windows++),
      () => Effect.sync(() => void windows--),
    );
    yield* Stream.handle(Changes, ({ window }, { caller }) => {
      const changes = numbered(SubscriptionRef.changes(state));
      return window && localPerson(caller)
        ? EffectStream.unwrap(Effect.as(opened, changes))
        : changes;
    });

    const everything = yield* Everywhere.make(
      {
        name: Effect.map(Setting.inspect("machines.name"), ({ value }) =>
          typeof value === "string" ? value : NodeOS.hostname(),
        ).pipe(
          Effect.orElseSucceed(() => NodeOS.hostname()),
          Effect.provideContext(yield* Effect.context<Extension.Services>()),
        ),
        running: running?.version,
        state,
        check: whenSettled(Effect.catch(askNow, failWith)),
        prepare,
        restart: restart(),
      },
      yield* Machine.Links,
    );
    yield* Command.handle(CheckMachines, () => everything.check);
    yield* Command.handle(Update, ({ only }, caller) => everything.update(only, caller));
    yield* Command.handle(Dismiss, () => everything.dismiss);
    yield* Stream.handle(Machines, () => numbered(everything.changes));

    if (!updated) return;
    if (owner)
      return yield* Effect.forkIn(Effect.repeat(check, Schedule.spaced("1 minute")), scope);

    /** Looks for a release and gets it, without showing a failure the next try may not have. */
    const lookAndGet = Effect.gen(function* () {
      if (yield* settled) yield* askNow;
      const { phase, available, failed } = yield* SubscriptionRef.get(state);
      if (!installed || phase !== "idle" || !available || failed || (yield* metered)) return;
      yield* preparing;
      yield* prepareNow.pipe(Effect.tapError(() => change(settledFrom)));
    }).pipe(busy.withPermit);

    yield* Effect.forkIn(
      Effect.gen(function* () {
        yield* Effect.sleep("15 seconds");
        for (let due = 0; ; yield* Effect.sleep("1 minute")) {
          // A timer stands still while the machine sleeps, so the clock says when an hour passed.
          if (Date.now() < due) continue;
          due = Date.now() + HOUR;
          yield* lookAndGet.pipe(
            Effect.catch(() => Effect.delay(lookAndGet, "2 minutes")),
            Effect.catch(failWith),
          );
        }
      }),
      scope,
    );
    yield* Effect.forkIn(
      EffectStream.unwrap(Setting.changes()).pipe(
        EffectStream.filter(({ item }) =>
          item._tag === "Changed" ? item.setting.id === TRACK : false,
        ),
        EffectStream.runForEach(() => check),
      ),
      scope,
    );
  }),
});
