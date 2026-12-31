import * as NodePath from "node:path";

import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";

import type { Chosen } from "./grok.ts";

const ISOLATED_ENV_KEYS = [
  "XAI_API_KEY",
  "GROK_CODE_XAI_API_KEY",
  "GROK_AUTH",
  "GROK_AUTH_PATH",
  "GROK_DEPLOYMENT_KEY",
  "GROK_AUTH_PROVIDER_COMMAND",
  "GROK_AUTH_PROVIDER_LABEL",
  "GROK_AUTH_TOKEN_TTL",
  "GROK_DISABLE_API_KEY_AUTH",
  "GROK_FORCE_LOGIN_TEAM_ID",
  "GROK_OIDC_ISSUER",
  "GROK_OIDC_CLIENT_ID",
  "GROK_OIDC_SCOPES",
  "GROK_OIDC_AUDIENCE",
  "GROK_OAUTH2_ISSUER",
  "GROK_OAUTH2_CLIENT_ID",
  "GROK_OAUTH2_SCOPES",
  "GROK_OAUTH2_PRINCIPAL_ID",
  "GROK_OAUTH2_PRINCIPAL_TYPE",
  "GROK_OAUTH2_REFERRER",
  "GROK_CONFIG",
  "GROK_CONFIG_PATH",
] as const;

export const resolveHome = (rawHome: string, userHome: string): string => {
  const trimmed = rawHome.trim();
  return trimmed ? NodePath.resolve(expandHomePath(trimmed, userHome)) : "";
};

export const effectiveHome = (chosen: Chosen, userHome: string, env: NodeJS.ProcessEnv): string => {
  const explicit = resolveHome(chosen.home, userHome);
  if (explicit) return explicit;
  const inherited = env.GROK_HOME?.trim();
  return inherited ? NodePath.resolve(inherited) : NodePath.resolve(userHome, ".grok");
};

export const hostEnvironment = (chosen: Chosen) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...base
    } = yield* HostProcess.Environment;
    const home = resolveHome(chosen.home, yield* HostProcess.HomeDirectory);
    if (home) {
      for (const key of ISOLATED_ENV_KEYS) delete base[key];
      base.GROK_HOME = home;
    }
    return {
      ...base,
      GROK_DISABLE_AUTOUPDATER: "1",
    } satisfies NodeJS.ProcessEnv;
  });

/** Where Grok Build saves its sessions. */
export const historyFolders = (chosen: Chosen) =>
  Effect.gen(function* () {
    const home = effectiveHome(
      chosen,
      yield* HostProcess.HomeDirectory,
      yield* HostProcess.Environment,
    );
    return [NodePath.join(home, "sessions")];
  });
