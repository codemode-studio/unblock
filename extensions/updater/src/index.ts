import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { Caller } from "@unblock/contracts/caller";
import { Command, Extension, Extensions, KernelHome, Setting, Stream } from "@unblock/sdk";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as EffectStream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const STABLE = NodeURL.fileURLToPath(new URL("../../../scripts/stable.ts", import.meta.url));
const TRACK = "settings.updateTrack";

const Track = Schema.Literals(["stable", "nightly"]);
type Track = typeof Track.Type;

const Release = Schema.Struct({
  version: Schema.String,
  tag: Schema.String,
  commit: Schema.String,
});

const Failure = Schema.Struct({
  version: Schema.String,
  commit: Schema.String,
  reason: Schema.String,
});

const Checked = Schema.Struct({
  track: Track,
  current: Schema.Struct({ version: Schema.NullOr(Schema.String), commit: Schema.String }),
  available: Schema.NullOr(Release),
  prepared: Schema.Boolean,
  failed: Schema.optional(Failure),
});

const Step = Schema.Literals(["fetch", "checkout", "install", "build"]);

const State = Schema.Struct({
  phase: Schema.Literals(["unsupported", "idle", "checking", "preparing", "ready", "restarting"]),
  track: Track,
  reason: Schema.optional(Schema.String),
  current: Schema.optional(Checked.fields.current),
  available: Schema.optional(Release),
  step: Schema.optional(Step),
  error: Schema.optional(Schema.String),
  failed: Schema.optional(Failure),
});
type State = typeof State.Type;

const Check = Command.make("updater.check", {
  title: "Check for updates",
  description:
    "Fetches release tags and answers the running version and the newest release on the update track.",
  access: "read",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: State,
});

const Prepare = Command.make("updater.prepare", {
  title: "Download the update",
  description:
    "Checks out the newest release on the update track beside the running version and builds it there, in the background. updater.state follows its steps.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({}),
  output: State,
});

const Restart = Command.make("updater.restart", {
  title: "Restart to update",
  description:
    "Stops the kernel, switches to the prepared release and starts it, going back to the running version when it does not start. With window, opens the desktop again.",
  access: "admin",
  expose: ["palette", "cli", "agent"],
  input: Schema.Struct({ window: Schema.optional(Schema.Boolean) }),
  output: State,
});

const Changes = Stream.make("updater.state", {
  title: "Update state",
  description:
    "The running version, the newest release on the update track and the update's progress.",
  input: Schema.Struct({}),
  item: State,
  access: "read",
});

const decodeChecked = Schema.decodeUnknownEffect(Schema.fromJsonString(Checked));
const decodeStep = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ step: Step })));
const decodeTrack = Schema.decodeUnknownOption(Track);

const exceptThreadAgent = (caller: Caller) =>
  caller.thread === undefined
    ? Effect.void
    : Effect.fail(
        new Command.Failure({
          reason:
            "A thread's agent can check for updates but not install them. Ask the person to update in Settings or with `un run`.",
        }),
      );

const refuse = (reason: string) => new Command.Failure({ reason });

const spaceOf = (directory: string | undefined) =>
  directory === undefined ? undefined : NodePath.basename(NodePath.dirname(directory));

const settledFrom = ({ track, current, available, failed }: State): State => ({
  phase: "idle",
  track,
  ...(current && { current }),
  ...(available && { available }),
  ...(failed && { failed }),
});

const lastLine = (text: string) => text.trim().split("\n").at(-1) ?? "";

export default Extension.make({
  activate: Effect.gen(function* () {
    const home = (yield* KernelHome).path;
    const extensions = yield* Extensions.Extensions;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const scope = yield* Effect.scope;
    const space = spaceOf(extensions.sources.find(({ source }) => source === "space")?.directory);
    const checkout = process.env.UNBLOCK_STABLE_CHECKOUT || undefined;
    const env = { UNBLOCK_HOME: home, UNBLOCK_STABLE_DIR: checkout ?? "" };
    const busy = yield* Semaphore.make(1);

    const track = Effect.map(Setting.inspect(TRACK), ({ value }) =>
      Option.getOrElse(decodeTrack(value), (): Track => "stable"),
    ).pipe(Effect.orElseSucceed((): Track => "stable"));

    const state = yield* SubscriptionRef.make<State>(
      checkout === undefined
        ? {
            phase: "unsupported",
            track: yield* track,
            reason:
              "This kernel didn’t start from the stable checkout, so it can’t update itself. `vp run stable start` starts one that can.",
          }
        : { phase: "idle", track: yield* track },
    );
    const change = (edit: (current: State) => State) => SubscriptionRef.update(state, edit);

    const stable = (args: ReadonlyArray<string>, onLine: (line: string) => Effect.Effect<void>) =>
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [STABLE, ...args], {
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
        const checked = yield* Effect.mapError(
          decodeChecked(output),
          () => "It answered nonsense.",
        );
        yield* change((current) => ({
          phase: checked.prepared ? "ready" : "idle",
          track: current.track,
          current: checked.current,
          ...(checked.available === null ? {} : { available: checked.available }),
          ...(checked.failed === undefined ? {} : { failed: checked.failed }),
        }));
      });

    const failWith = (error: string) => change((current) => ({ ...settledFrom(current), error }));

    const settled = Effect.map(
      SubscriptionRef.get(state),
      ({ phase }) => phase !== "unsupported" && phase !== "preparing" && phase !== "restarting",
    );

    const checkNow = Effect.gen(function* () {
      const chosen = yield* track;
      yield* change((current) => ({ ...settledFrom(current), phase: "checking", track: chosen }));
      let output = "";
      yield* stable(["check", "--track", chosen], (line) =>
        Effect.sync(() => {
          output = line;
        }),
      ).pipe(
        Effect.andThen(() => settle(output)),
        Effect.catch((error: string) => failWith(error)),
      );
    });

    const check = Effect.when(busy.withPermit(Effect.when(checkNow, settled)), settled);

    const prepare = Effect.gen(function* () {
      const chosen = yield* track;
      let output = "";
      yield* stable(["prepare", "--track", chosen], (line) => {
        const step = decodeStep(line);
        if (step._tag === "Some")
          return change((current) => ({ ...current, step: step.value.step }));
        return Effect.sync(() => {
          output = line;
        });
      }).pipe(
        Effect.andThen(() => settle(output)),
        Effect.catch((error: string) => failWith(`Couldn’t prepare the update: ${error}`)),
      );
    });

    const supported = Effect.gen(function* () {
      const current = yield* SubscriptionRef.get(state);
      if (current.phase === "unsupported") return yield* refuse(current.reason ?? "");
      return current;
    });

    yield* Command.handle(Check, () => Effect.andThen(check, SubscriptionRef.get(state)));

    yield* Command.handle(Prepare, (_, caller) =>
      Effect.gen(function* () {
        yield* exceptThreadAgent(caller);
        const started = yield* busy.withPermit(
          Effect.gen(function* () {
            const current = yield* supported;
            if (current.phase === "preparing" || current.phase === "ready") return false;
            if (current.phase !== "idle") {
              return yield* refuse("Unblock is restarting to update.");
            }
            if (current.available === undefined) {
              return yield* refuse("Unblock is up to date. Check for updates first.");
            }
            yield* change((now) => ({ ...settledFrom(now), phase: "preparing", step: "fetch" }));
            return true;
          }),
        );
        if (started) yield* Effect.forkIn(busy.withPermit(prepare), scope);
        return yield* SubscriptionRef.get(state);
      }),
    );

    yield* Command.handle(Restart, ({ window }, caller) =>
      Effect.gen(function* () {
        yield* exceptThreadAgent(caller);
        const current = yield* supported;
        if (current.phase !== "ready") {
          return yield* refuse("No update is ready. Download one first.");
        }
        const log = NodeFS.openSync(`${checkout}.update.log`, "a", 0o600);
        const helper = NodeChildProcess.spawn(
          process.execPath,
          [
            STABLE,
            "switch",
            ...(window ? ["--window"] : []),
            ...(space === undefined ? [] : ["--space", space]),
          ],
          { detached: true, env: { ...process.env, ...env }, stdio: ["ignore", log, log] },
        );
        NodeFS.closeSync(log);
        helper.unref();
        yield* change((now) => ({ ...now, phase: "restarting" }));
        return yield* SubscriptionRef.get(state);
      }),
    );

    yield* Stream.handle(Changes, () =>
      SubscriptionRef.changes(state).pipe(
        EffectStream.zipWithIndex,
        EffectStream.map(([item, index]) => ({ sequence: index + 1, item })),
      ),
    );

    if (checkout === undefined) return;
    yield* Effect.forkIn(Effect.repeat(check, Schedule.spaced("6 hours")), scope);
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
