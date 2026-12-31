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

import { type Chosen, splitLaunchArguments } from "./antigravity.ts";

const LINUX_CA_BUNDLES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/ca-bundle.pem",
  "/etc/ssl/cert.pem",
] as const;

const ISOLATED_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GEMINI_BASE_URL",
  "GEMINI_DEFAULT_PROJECT",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "AGY_ACCOUNT",
  "AGY_ADC_AUTH",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_GATEWAY_AUTH",
  "AGY_ACP_ENABLE_OAUTH",
  "AGY_CDE_ENTERPRISE_AUTH",
  "AGY_CDE_SEAMLESS_AUTH",
  "AGY_CLI_TOKEN_SEEDED",
  "AGY_LLM_GATEWAY_API_KEY",
  "AGY_LLM_GATEWAY_HEADERS",
  "AGY_LLM_GATEWAY_CA_CERT",
  "ANTIGRAVITY_APP_DATA_DIR",
  "ANTIGRAVITY_CREDENTIAL_SCOPE",
  "ANTIGRAVITY_GEMINI_DIR",
  "GEMINI_HOME",
] as const;

const ISOLATED_ENV_UPPER = new Set<string>(ISOLATED_ENV_KEYS);

const resolveLinuxCaBundle = (env: NodeJS.ProcessEnv): string | undefined => {
  if (env.SSL_CERT_FILE?.trim()) return env.SSL_CERT_FILE;
  if (process.platform !== "linux") return undefined;
  return LINUX_CA_BUNDLES.find((candidate) => NodeFS.existsSync(candidate));
};

export const resolveHome = (rawHome: string, userHome: string): string => {
  const trimmed = rawHome.trim();
  return trimmed ? NodePath.resolve(expandHomePath(trimmed, userHome)) : "";
};

export const resolveProfile = (chosen: Chosen, userHome: string) => {
  const args = splitLaunchArguments(chosen.launchArguments);
  const extra: string[] = [];
  let home = chosen.home;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      extra.push(...args.slice(i));
      break;
    }
    const flag = /^--gemini[-_]dir(?:=(.*))?$/.exec(arg);
    if (!flag) {
      extra.push(arg);
      continue;
    }
    const value = flag[1] ?? args[i + 1];
    if (!value?.trim() || value.startsWith("--")) {
      extra.push(arg);
      continue;
    }
    if (flag[1] === undefined) i++;
    home = value;
  }
  const explicitHome = resolveHome(home, userHome);
  return {
    explicitHome,
    effectiveHome: explicitHome || NodePath.resolve(userHome, ".gemini"),
    acpArgs: explicitHome ? ["acp", "--gemini-dir", explicitHome, ...extra] : ["acp", ...extra],
  };
};

export const hostEnvironment = (explicitHome: string) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...base
    } = yield* HostProcess.Environment;
    const caBundle = resolveLinuxCaBundle(base);
    if (explicitHome) {
      for (const existing of Object.keys(base)) {
        if (ISOLATED_ENV_UPPER.has(existing.toUpperCase())) delete base[existing];
      }
      base.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
      base.SSH_CONNECTION ||= "127.0.0.1 0 127.0.0.1 0";
      base.GEMINI_HOME = explicitHome;
    }
    return {
      ...base,
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      ...(caBundle ? { SSL_CERT_FILE: caBundle } : {}),
    } satisfies NodeJS.ProcessEnv;
  });

const HISTORY_FOLDERS = [
  "antigravity",
  "antigravity-cli",
  "antigravity-ide",
  "antigravity-acp",
  "antigravity-backup",
];

/** Where Antigravity's apps and its CLI save their conversations. */
export const historyFolders = (chosen: Chosen) =>
  Effect.gen(function* () {
    const userHome = yield* HostProcess.HomeDirectory;
    const { effectiveHome, explicitHome } = resolveProfile(chosen, userHome);
    const inHome = HISTORY_FOLDERS.map((name) => NodePath.join(effectiveHome, name));
    return explicitHome ? inHome : [...inHome, NodePath.join(userHome, ".config", "antigravity")];
  });
