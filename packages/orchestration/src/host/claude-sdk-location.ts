import * as NodeModule from "node:module";

import type { NpmPackage } from "./npm-package.ts";

/** Anthropic's licence doesn't let a download of Unblock carry it. pnpm-lock.yaml has the same version and hash. */
export const CLAUDE_SDK = {
  name: "@anthropic-ai/claude-agent-sdk",
  version: "0.3.326",
  integrity:
    "sha512-BUTSky/4YWfL/MxC+4kV0NDbJFjbJPoQMFEk/s9G6hV9LUfYPMbsWz94bFQ7ZIo2ubj2xwJ2c2NVxkNlQhVw+Q==",
} as const satisfies NpmPackage;

const VARIABLE = "UNBLOCK_CLAUDE_SDK";
let location: string | undefined;

/** Makes this process load the SDK from `url`, its `sdk.mjs` outside Unblock's own packages. */
export const loadClaudeSdkFrom = (url: string) => {
  NodeModule.registerHooks({
    resolve: (specifier, context, nextResolve) =>
      specifier === CLAUDE_SDK.name
        ? { url, format: "module", shortCircuit: true }
        : nextResolve(specifier, context),
  });
  location = url;
};

/** What a process of ours that imports the SDK needs to find the one this process loaded, and no other. */
export const claudeSdkEnvironment = (): Readonly<Record<string, string | undefined>> => ({
  [VARIABLE]: location,
});

/** Loads the SDK where the process that started this one said it is. */
export const loadGivenClaudeSdk = () => {
  const url = process.env[VARIABLE];
  delete process.env[VARIABLE];
  if (url) loadClaudeSdkFrom(url);
};
