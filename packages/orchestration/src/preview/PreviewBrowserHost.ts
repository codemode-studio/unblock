// Ported from T3 Code (https://github.com/pingdotgg/t3code), apps/server/src/preview/PreviewBrowserHost.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/orchestration/LICENSE-T3CODE.

// oxlint-disable-next-line effecttsgo/node-builtin-import -- the message is built without services.
import * as NodePath from "node:path";

import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const NO_SANDBOX_SIGNATURE = "No usable sandbox";
/** What chrome-headless-shell prints itself when started sandboxed as root. */
const ROOT_SANDBOX_SIGNATURE = "Running as root without --no-sandbox";

export const sandboxDisabled = (env: Readonly<Record<string, string | undefined>>) =>
  env.UNBLOCK_CHROMIUM_NO_SANDBOX === "1";

const APPARMOR_PROFILE_PATH = "/etc/apparmor.d/un-chrome-headless-shell";

/** Match Ubuntu's Chrome profile, for every version in this browser's own folder and nothing else. */
const allowSandbox = (executable: string) => {
  const versions = NodePath.dirname(NodePath.dirname(executable));
  const profile = [
    "abi <abi/4.0>,",
    "include <tunables/global>",
    `profile un-chrome-headless-shell "${versions}/*/${NodePath.basename(executable)}" flags=(unconfined) { userns, }`,
  ];
  return `printf '%s\\n' ${profile.map((line) => `'${line}'`).join(" ")} | sudo tee ${APPARMOR_PROFILE_PATH} && sudo apparmor_parser -r ${APPARMOR_PROFILE_PATH}`;
};

export class PreviewBrowserSandboxError extends Schema.TaggedError<PreviewBrowserSandboxError>()(
  "PreviewBrowserSandboxError",
  { executable: Schema.String },
) {
  override get message(): string {
    return `This machine blocks the sandbox Unblock's browser runs in (AppArmor on Ubuntu 23.10+). Ask the user to allow it once by running \`${allowSandbox(this.executable)}\` there, then try again.`;
  }
}

export class PreviewBrowserLibrariesError extends Schema.TaggedError<PreviewBrowserLibrariesError>()(
  "PreviewBrowserLibrariesError",
  { libraries: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `This machine is missing libraries Unblock's browser needs: ${this.libraries.join(", ")}. Ask the user to install them and a font with its package manager, then try again.`;
  }
}

/** Chrome will not start its sandbox as root (crbug.com/638180), which no host setup fixes. */
export class PreviewBrowserRootError extends Schema.TaggedError<PreviewBrowserRootError>()(
  "PreviewBrowserRootError",
  {},
) {
  override get message(): string {
    return "Unblock's kernel runs as root here, where Chrome's sandbox cannot start. Run it as another user, or restart it with `UNBLOCK_CHROMIUM_NO_SANDBOX=1` in its environment, which turns the sandbox off.";
  }
}

export type PreviewBrowserHostError =
  | PreviewBrowserSandboxError
  | PreviewBrowserLibrariesError
  | PreviewBrowserRootError;

const MISSING_LIBRARY = /^\s*(\S+) => not found$/gm;
const LOADER_ERROR = /error while loading shared libraries: ([^:\s]+)/;

export const diagnoseLaunchFailure = Effect.fn("PreviewBrowserHost.diagnoseLaunchFailure")(
  function* (input: {
    readonly executable: string;
    readonly output: string;
  }) {
    if (input.output.includes(ROOT_SANDBOX_SIGNATURE)) return new PreviewBrowserRootError();
    if (input.output.includes(NO_SANDBOX_SIGNATURE)) {
      // Playwright reports Chrome's refusal to sandbox as root as a sandbox failure too.
      return (yield* HostProcess.UserId) === 0
        ? new PreviewBrowserRootError()
        : new PreviewBrowserSandboxError({ executable: input.executable });
    }
    if ((yield* HostProcess.Platform) !== "linux") return undefined;
    const libraries = yield* missingLibraries(input.executable);
    return libraries.length === 0
      ? undefined
      : new PreviewBrowserLibrariesError({ libraries });
  },
);

/** Detect missing libraries with --version; ldd can report misses that NixOS nix-ld provides. */
const missingLibraries = Effect.fn("PreviewBrowserHost.missingLibraries")(function* (
  executable: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const run = (command: string, args: ReadonlyArray<string>) =>
    spawner
      .string(ChildProcess.make(command, args, { stdin: "ignore" }), { includeStderr: true })
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
  const loaderError = LOADER_ERROR.exec(yield* run(executable, ["--version"]))?.[1];
  if (loaderError === undefined) return [];
  const listed = [...(yield* run("ldd", [executable])).matchAll(MISSING_LIBRARY)].map(
    (match) => match[1]!,
  );
  return listed.length > 0 ? listed : [loaderError];
});
