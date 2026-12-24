import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  archiveName,
  fetchNpmPackage,
  type NpmPackage,
  NpmPackageUnavailable,
} from "./npm-package.ts";

/** Anthropic's licence doesn't let a download of Unblock carry it. pnpm-lock.yaml has the same version and hash. */
export const CLAUDE_SDK = {
  name: "@anthropic-ai/claude-agent-sdk",
  version: "0.3.326",
  integrity:
    "sha512-BUTSky/4YWfL/MxC+4kV0NDbJFjbJPoQMFEk/s9G6hV9LUfYPMbsWz94bFQ7ZIo2ubj2xwJ2c2NVxkNlQhVw+Q==",
} as const satisfies NpmPackage;

export class ClaudeSdkMissing extends Schema.TaggedError<ClaudeSdkMissing>()("ClaudeSdkMissing", {
  message: Schema.String,
}) {}

const isInstalled = () => {
  try {
    NodeModule.createRequire(import.meta.url).resolve(CLAUDE_SDK.name);
    return true;
  } catch {
    return false;
  }
};

let ready = isInstalled();
const fetching = Semaphore.makeUnsafe(1);

/** Whether the code that imports the SDK can load. */
export const hasClaudeSdk = () => ready;

/** Fetches the SDK into the cache of `home` when Unblock came without it, for the code that imports it. */
export const fetchClaudeSdk = (home: string) =>
  Effect.gen(function* () {
    if (ready) return;
    const folder = NodePath.join(home, "cache", "claude-agent-sdk", CLAUDE_SDK.version);
    const unpacked = yield* Effect.tryPromise({
      try: () => fetchNpmPackage(CLAUDE_SDK, folder),
      catch: (error) => {
        const said = error instanceof Error ? error.message : String(error);
        const offline = error instanceof NpmPackageUnavailable && error.problem === "offline";
        return new ClaudeSdkMissing({
          message: `Claude Code needs Anthropic’s Claude Agent SDK, which Unblock downloads from npm once. ${said}${
            offline
              ? ` Connect to the internet, then refresh Claude Code. Without internet here, put ${archiveName(CLAUDE_SDK)} from npm in ${folder}.`
              : ""
          }`,
        });
      },
    });
    const url = NodeURL.pathToFileURL(NodePath.join(unpacked, "sdk.mjs")).href;
    NodeModule.registerHooks({
      resolve: (specifier, context, nextResolve) =>
        specifier === CLAUDE_SDK.name
          ? { url, format: "module", shortCircuit: true }
          : nextResolve(specifier, context),
    });
    ready = true;
  }).pipe(fetching.withPermit);
