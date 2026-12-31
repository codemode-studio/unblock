import * as NodePath from "node:path";

import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";

const ISOLATED_ENV_KEYS = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORGANIZATION",
  "OPENAI_PROJECT",
  "CODEX_ACCESS_TOKEN",
  "CHATGPT_BASE_URL",
] as const;

const ISOLATED_ENV_UPPER = new Set<string>(ISOLATED_ENV_KEYS);

export const resolveHome = (rawHome: string, userHome: string): string => {
  const trimmed = rawHome.trim();
  return trimmed ? NodePath.resolve(expandHomePath(trimmed, userHome)) : "";
};

export const effectiveHome = (
  rawHome: string,
  userHome: string,
  env: NodeJS.ProcessEnv,
): string => {
  const explicit = resolveHome(rawHome, userHome);
  if (explicit) return explicit;
  const inherited = env.CODEX_HOME?.trim();
  return inherited ? NodePath.resolve(inherited) : NodePath.resolve(userHome, ".codex");
};

export const codexHostEnvironment = (rawHome: string) =>
  Effect.gen(function* () {
    const base: NodeJS.ProcessEnv = {
      ...(yield* HostProcess.Environment),
      [THREAD_CREDENTIAL_ENV]: undefined,
      [THREAD_HOME_ENV]: undefined,
      [THREAD_SOCKET_ENV]: undefined,
    };
    const homePath = resolveHome(rawHome, yield* HostProcess.HomeDirectory);
    if (homePath) {
      for (const existing of Object.keys(base)) {
        if (ISOLATED_ENV_UPPER.has(existing.toUpperCase())) base[existing] = undefined;
      }
      for (const key of ISOLATED_ENV_KEYS) base[key] = undefined;
      base.CODEX_HOME = homePath;
    }
    return { environment: base, homePath };
  });

/** Where Codex saves its sessions, and those a person archived. */
export const historyFolders = (rawHome: string) =>
  Effect.gen(function* () {
    const home = effectiveHome(
      rawHome,
      yield* HostProcess.HomeDirectory,
      yield* HostProcess.Environment,
    );
    return ["sessions", "archived_sessions"].map((name) => NodePath.join(home, name));
  });
