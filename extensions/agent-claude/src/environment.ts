import * as NodePath from "node:path";

import {
  THREAD_CREDENTIAL_ENV,
  THREAD_HOME_ENV,
  THREAD_SOCKET_ENV,
} from "@unblock/contracts/kernel";
import * as HostProcess from "@unblock/orchestration-shared/HostProcess";
import { expandHomePath } from "@unblock/provider-core/server/pathExpansion";
import * as Effect from "effect/Effect";

const ISOLATED_ENV_KEYS = new Set<string>([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_ORGANIZATION_UUID",
  "CLAUDE_CODE_ACCOUNT_UUID",
]);

export const resolveHome = (rawHome: string, userHome: string): string => {
  const trimmed = rawHome.trim();
  return trimmed ? NodePath.resolve(expandHomePath(trimmed, userHome)) : "";
};

/** Where Claude Code saves its sessions. */
export const historyFolders = (rawHome: string) =>
  Effect.map(claudeHostEnvironment(rawHome), ({ environment, homePath, userHome }) => [
    NodePath.resolve(
      homePath || environment.CLAUDE_CONFIG_DIR?.trim() || NodePath.join(userHome, ".claude"),
      "projects",
    ),
  ]);

export const claudeHostEnvironment = (rawHome: string) =>
  Effect.gen(function* () {
    const {
      [THREAD_CREDENTIAL_ENV]: _credential,
      [THREAD_HOME_ENV]: _home,
      [THREAD_SOCKET_ENV]: _socket,
      ...base
    } = yield* HostProcess.Environment;
    const userHome = yield* HostProcess.HomeDirectory;
    const homePath = resolveHome(rawHome, userHome);
    if (homePath) {
      for (const existing of Object.keys(base)) {
        if (ISOLATED_ENV_KEYS.has(existing.toUpperCase())) delete base[existing];
      }
    }
    return { environment: base, homePath, userHome };
  });
