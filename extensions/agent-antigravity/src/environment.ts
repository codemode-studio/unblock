import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";

import type { Chosen } from "./antigravity.ts";

const LINUX_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
] as const;

const resolveLinuxCaBundle = (env: NodeJS.ProcessEnv): string | undefined => {
  if (env.SSL_CERT_FILE?.trim()) return env.SSL_CERT_FILE;
  if (process.platform !== "linux") return undefined;
  return LINUX_CA_BUNDLES.find((candidate) => NodeFS.existsSync(candidate));
};

export const resolveHome = (rawHome: string, userHome: string): string => {
  const trimmed = rawHome.trim();
  return trimmed ? NodePath.resolve(expandHomePath(trimmed, userHome)) : "";
};

export const hostEnvironment = (chosen: Chosen) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...base
    } = yield* HostProcess.Environment;
    const caBundle = resolveLinuxCaBundle(base);
    const home = resolveHome(chosen.home, yield* HostProcess.HomeDirectory);
    if (home) {
      for (const key of [
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_GENAI_USE_VERTEXAI",
        "AGY_ACP_CCPA_PROJECT",
        "AGY_ACP_ENABLE_OAUTH",
      ])
        delete base[key];
      // agy 1.5 uses one system keyring entry across profiles unless running over SSH.
      base.SSH_CONNECTION ||= "127.0.0.1 0 127.0.0.1 0";
      base.GEMINI_HOME = home;
    }
    return {
      ...base,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      ...(caBundle ? { SSL_CERT_FILE: caBundle } : {}),
    } satisfies NodeJS.ProcessEnv;
  });
