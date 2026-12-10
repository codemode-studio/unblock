import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Route from "@unblock/extension-machines/Route";
import { readTailscaleOutput, TailscaleProgram } from "@unblock/tailscale";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { ChildProcessSpawner } from "effect/process";
import * as Stream from "effect/Stream";

import * as Tailnet from "./tailnet.ts";

export interface Settings {
  readonly expose: { readonly enabled: boolean; readonly port: number };
  readonly program: string;
}

export const DESCRIPTOR: Route.Descriptor = {
  id: "tailscale",
  title: "Tailscale",
  order: 20,
  setting: "tailscale.expose",
};

/** How often an exposed machine reads Tailscale's state again. */
export const FOLLOW_INTERVAL = "30 seconds";
export const HINT_LIFE_MS = 5 * 60_000;
const SERVE_TIMEOUT = Duration.seconds(10);
const MAC_APP = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const DEFAULT_PROGRAM = "tailscale";

const isExecutable = (path: string) => {
  try {
    NodeFS.accessSync(path, NodeFS.constants.X_OK);
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The program to run for the `tailscale.program` setting. On macOS the app
 * keeps its command inside the bundle, so when `tailscale` is the setting
 * and no such program is on PATH, the app's is used.
 */
const programFor = (setting: string) => {
  if (setting !== DEFAULT_PROGRAM) return setting;
  if (process.platform !== "darwin") return undefined;
  const onPath = (process.env.PATH ?? "")
    .split(NodePath.delimiter)
    .some((folder) => folder !== "" && isExecutable(NodePath.join(folder, DEFAULT_PROGRAM)));
  return onPath || !isExecutable(MAC_APP) ? undefined : MAC_APP;
};

const OFF: Route.Exposure = { status: { _tag: "Off" }, binds: [] };

const same = <A>(a: A, b: A) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The `tailscale` route. It runs only `status --json`, `debug prefs`,
 * `serve status --json` and `whois --json <address>`, and runs nothing at all
 * while exposure is off and no one asks for machines or hints.
 */
export const make = (options: {
  readonly settings: Effect.Effect<Settings>;
  readonly changes: Stream.Stream<Settings>;
}) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
    let last: Tailnet.Tailnet | undefined;
    const hints = new Map<string, { readonly at: number; readonly hint: string | undefined }>();

    const run = (
      program: string,
      subcommand: "status" | "serve" | "debug" | "whois",
      args: ReadonlyArray<string>,
      timeout?: Duration.Duration,
    ) =>
      readTailscaleOutput(subcommand, args, timeout).pipe(
        Effect.provideService(TailscaleProgram, programFor(program)),
        Effect.provideContext(context),
      );

    const readTailnet = (program: string) =>
      run(program, "status", ["status", "--json"]).pipe(
        Effect.mapError(Tailnet.problemOf),
        Effect.flatMap((text) => {
          const tailnet = Tailnet.parseStatus(text);
          if (tailnet === undefined) {
            return Effect.fail<Tailnet.Problem>({
              reason: "other",
              message: Tailnet.texts.unreadable,
            });
          }
          last = tailnet;
          return Effect.succeed(tailnet);
        }),
      );

    const exposureNow = ({ expose, program }: Settings) =>
      readTailnet(program).pipe(
        Effect.flatMap((tailnet) =>
          run(program, "debug", ["debug", "prefs"]).pipe(
            Effect.map(Tailnet.shieldsUp),
            Effect.orElseSucceed(() => false),
            Effect.map((shielded) => Tailnet.exposureOf(tailnet, expose.port, shielded)),
          ),
        ),
        Effect.catch((problem): Effect.Effect<Route.Exposure> =>
          Effect.succeed({ status: { _tag: "Unavailable", ...problem }, binds: [] }),
        ),
      );

    const implementation: Route.Implementation = {
      exposure: options.changes.pipe(
        Stream.changesWith(same),
        Stream.switchMap((settings) =>
          settings.expose.enabled
            ? Stream.tick(FOLLOW_INTERVAL).pipe(Stream.mapEffect(() => exposureNow(settings)))
            : Stream.make(OFF),
        ),
        Stream.changesWith(same),
      ),

      discover: Effect.gen(function* () {
        const { expose, program } = yield* options.settings;
        const tailnet = yield* readTailnet(program);
        const problem = Tailnet.problemOfState(tailnet.backendState);
        if (problem !== undefined) return yield* Effect.fail(problem);
        return Tailnet.candidatesOf(tailnet, expose.port);
      }).pipe(Effect.mapError((problem) => new Route.RouteUnavailable(problem))),

      hint: (address) =>
        Effect.gen(function* () {
          if (!Tailnet.isTailnetAddress(address, last)) return undefined;
          const now = yield* Clock.currentTimeMillis;
          for (const [key, old] of hints) {
            if (now - old.at >= HINT_LIFE_MS) hints.delete(key);
          }
          const kept = hints.get(address);
          if (kept !== undefined) return kept.hint;
          const { program } = yield* options.settings;
          const hint = yield* run(program, "whois", ["whois", "--json", address]).pipe(
            Effect.map((text) => Tailnet.describeWhois(text, last?.userId)),
            Effect.orElseSucceed(() => undefined),
          );
          hints.set(address, { at: now, hint });
          return hint;
        }),

      explain: (bind, failure) =>
        Effect.gen(function* () {
          if (failure === "no-address") {
            return new Route.RouteUnavailable({
              reason: "no-address",
              message: Tailnet.texts.noAddress,
            });
          }
          if (failure !== "in-use") return undefined;
          const { program } = yield* options.settings;
          const served = yield* run(
            program,
            "serve",
            ["serve", "status", "--json"],
            SERVE_TIMEOUT,
          ).pipe(
            Effect.map((text) => Tailnet.serves(text, bind.port)),
            Effect.option,
          );
          return new Route.RouteUnavailable({
            reason: "port-taken",
            message: Option.getOrElse(served, () => false)
              ? Tailnet.texts.servedPort(bind.port)
              : Tailnet.texts.takenPort(bind.host, bind.port),
          });
        }),
    };
    return implementation;
  });
