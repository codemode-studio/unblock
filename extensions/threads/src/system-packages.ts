import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { resolveCommandPath } from "@unblock/orchestration-shared/shell";
import type { ProviderMaintenanceCapabilities } from "@unblock/provider-core/server/maintenance";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@unblock/provider-core/server/maintenanceResolver";
import * as Cache from "effect/Cache";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

const PRESENT = "omarchy-launch-floating-terminal-with-presentation";
const FULL_UPGRADE = "sudo pacman -Syu";
const LAUNCH_ANSWERS_WITHIN = "2 seconds";
const LOOKUP_TIMEOUT_MS = 60_000;

/** `checkupdates` ends with this when nothing is newer. */
const NOTHING_NEWER = 2;

interface Said {
  readonly code: number | null;
  readonly text: string;
}

const ask = (program: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  Effect.callback<Said>((resume) => {
    const child = NodeChildProcess.execFile(
      program,
      args,
      { env: { ...process.env, LC_ALL: "C", ...env }, timeout: LOOKUP_TIMEOUT_MS },
      (_error, stdout) => resume(Effect.succeed({ code: child.exitCode, text: stdout.trim() })),
    );
    return Effect.sync(() => child.kill());
  });

const find = (program: string) => resolveCommandPath(program, { env: process.env });

/** The program's own version in a package's `epoch:version-release`. */
const programVersion = (version: string) => version.replace(/^\d+:/, "").replace(/-[^-]+$/, "");

/** What lists each newer package as `name old -> new`. */
const newerVersions = (listing: string) =>
  new Map(
    listing.split("\n").flatMap((line) => {
      const [, name, version] = /^(\S+) \S+ -> (\S+)$/.exec(line) ?? [];
      return name === undefined || version === undefined ? [] : [[name, version] as const];
    }),
  );

/** The file an agent runs, unless another package manager put it there. */
const programOf = ({ installPath, provider, update }: ProviderMaintenanceCapabilities) =>
  installPath ?? (update?.lockKey === `${provider}-native` ? update.executable : undefined);

/**
 * The system's own package manager, where it is pacman. It needs the person's password and updates
 * everything at once, since Arch doesn't support updating one package alone, so it runs in a
 * terminal they see and never by itself.
 */
export const make = Effect.fnUntraced(function* (folder: string) {
  if (process.platform !== "linux") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const pacman = yield* find("pacman");
  const checkUpdates = yield* find("checkupdates");
  if (!pacman || !checkUpdates) return undefined;

  const present = (yield* find("omarchy-update")) ? yield* find(PRESENT) : null;
  const terminal = yield* find("xdg-terminal-exec");
  const name = present ? "Omarchy" : "pacman";
  const command = present ? "omarchy update" : FULL_UPGRADE;
  const launcher = present
    ? { program: present, args: ["omarchy-update"] }
    : terminal
      ? {
          program: terminal,
          args: ["sh", "-c", `${FULL_UPGRADE}; printf '\\nPress Enter to close. '; read -r _`],
        }
      : undefined;

  const newer = yield* Effect.cachedWithTTL(
    Effect.map(
      ask(checkUpdates, ["--nocolor"], { CHECKUPDATES_DB: NodePath.join(folder, "pacman") }),
      ({ code, text }) => (code === 0 || code === NOTHING_NEWER ? newerVersions(text) : undefined),
    ),
    "5 seconds",
  );
  const latestOf = Effect.fnUntraced(function* (owner: string) {
    const listed = yield* newer;
    if (listed === undefined) return null;
    const installed = (yield* ask(pacman, ["-Q", owner])).text.split(" ")[1];
    const version = listed.get(owner) ?? installed;
    return version === undefined ? null : programVersion(version);
  });

  const owners = yield* Cache.make({
    capacity: 64,
    timeToLive: "1 hour",
    lookup: Effect.fnUntraced(function* (program: string) {
      const { code, text } = yield* ask(pacman, ["-Qqo", program]);
      if (code !== 0 || text === "") return undefined;
      const foreign = yield* ask(pacman, ["-Qqm", text]);
      return foreign.code === 0 ? undefined : text;
    }),
  });

  const managed = new WeakSet<ProviderMaintenanceCapabilities>();

  return {
    name,
    command,
    manages: (capabilities: ProviderMaintenanceCapabilities) => managed.has(capabilities),
    /** The same agent as its package has it, when the system's repositories installed it. */
    claim: Effect.fnUntraced(function* (
      capabilities: ProviderMaintenanceCapabilities,
      options?: { readonly fresh?: boolean },
    ) {
      const program = programOf(capabilities);
      if (program === undefined) return capabilities;
      if (options?.fresh) yield* Cache.invalidate(owners, program);
      const owner = yield* Cache.get(owners, program);
      if (owner === undefined) return capabilities;
      const claimed: ProviderMaintenanceCapabilities = {
        ...makeManualOnlyProviderMaintenanceCapabilities({
          provider: capabilities.provider,
          packageName: capabilities.packageName,
          installPath: program,
          manualCommand: command,
          lookupLatestVersion: latestOf(owner),
        }),
        latestVersionCacheKey: ["pacman", owner].join("\0"),
        ...(capabilities.commandPath && { commandPath: capabilities.commandPath }),
      };
      managed.add(claimed);
      return claimed;
    }),
    /** Says when packages may have changed: once at first, then as they do. */
    changes: Stream.unwrap(
      Effect.gen(function* () {
        const conf = yield* find("pacman-conf");
        const database = conf ? (yield* ask(conf, ["DBPath"])).text : "";
        return fs.watch(NodePath.join(database || "/var/lib/pacman", "local"));
      }),
    ).pipe(Stream.merge(Stream.make(undefined)), Stream.debounce("3 seconds")),
    canOpen: () => !!launcher && !!(process.env.WAYLAND_DISPLAY || process.env.DISPLAY),
    /** Opens the update in a terminal on this machine's screen. */
    open: Effect.callback<void, string>((resume) => {
      if (!launcher) return resume(Effect.fail("This machine has no terminal to open."));
      const failed = (why: string) => resume(Effect.fail(`The terminal couldn't open: ${why}`));
      const child = NodeChildProcess.spawn(launcher.program, launcher.args, {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", (error) => failed(error.message));
      child.once("exit", (code) =>
        code === 0 ? resume(Effect.void) : failed(`it exited with code ${code}.`),
      );
      child.unref();
    }).pipe(Effect.timeoutOrElse({ duration: LAUNCH_ANSWERS_WITHIN, orElse: () => Effect.void })),
  };
});
