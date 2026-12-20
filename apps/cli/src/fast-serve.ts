import { isSpaceId } from "./home-pure.ts";
import { printable } from "./printable.ts";

const LEVELS = new Set(["debug", "info", "warn", "error"]);

type Level = "debug" | "info" | "warn" | "error";

interface ParsedServe {
  readonly level: Level | undefined;
  readonly space: string | undefined;
}

const parseServeArgs = (args: ReadonlyArray<string>): ParsedServe | undefined => {
  if (args[0] !== "serve") return undefined;

  let level: Level | undefined;
  let space: string | undefined;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--log-level") {
      if (level !== undefined || i + 1 >= args.length) return undefined;
      const val = args[++i]!;
      if (!LEVELS.has(val)) return undefined;
      level = val as Level;
    } else if (arg.startsWith("--log-level=")) {
      if (level !== undefined) return undefined;
      const val = arg.slice("--log-level=".length);
      if (!LEVELS.has(val)) return undefined;
      level = val as Level;
    } else if (arg === "--space") {
      if (space !== undefined || i + 1 >= args.length) return undefined;
      space = args[++i]!;
    } else if (arg.startsWith("--space=")) {
      if (space !== undefined) return undefined;
      space = arg.slice("--space=".length);
    } else {
      return undefined;
    }
  }

  if (space !== undefined && !isSpaceId(space)) return undefined;
  return { level, space };
};

/**
 * Direct entry for foreground `un serve [--log-level <level>] [--space <space>]`,
 * skipping `cli.ts`, `effect/cli`, and `@unblock/client` in the kernel process.
 */
export const tryFastServe = async (args: ReadonlyArray<string>): Promise<boolean> => {
  const parsed = parseServeArgs(args);
  if (parsed === undefined) return false;

  const envLevel = process.env.UNBLOCK_LOG_LEVEL;
  let chosen: Level;
  if (parsed.level !== undefined) {
    chosen = parsed.level;
  } else if (envLevel === undefined || envLevel === "") {
    chosen = "info";
  } else if (LEVELS.has(envLevel)) {
    chosen = envLevel as Level;
  } else {
    return false;
  }

  const [
    NodeRuntime,
    NodeServices,
    Cause,
    Console,
    Effect,
    Logger,
    Runtime,
    { serve },
    { VERSION },
  ] = await Promise.all([
    import("@effect/platform-node/NodeRuntime"),
    import("@effect/platform-node/NodeServices"),
    import("effect/Cause"),
    import("effect/Console"),
    import("effect/Effect"),
    import("effect/Logger"),
    import("effect/Runtime"),
    import("./serve.ts"),
    import("./version.ts"),
  ]);

  serve({ level: chosen, version: VERSION, space: parsed.space }).pipe(
    Effect.catch((error) =>
      Console.error(printable(error.message)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
      ),
    ),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
        ? Effect.void
        : Effect.logError(cause).pipe(Effect.provideService(Logger.LogToStderr, true)),
    ),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
  return true;
};
