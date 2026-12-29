// Ported from T3 Code (https://github.com/pingdotgg/t3code), packages/provider-core/src/server/pathExpansion.ts
// at commit b8dbec2cb908aaee156880c5237606370132cce8.
// Copyright (c) 2026 T3 Tools Inc. MIT License: see packages/provider-core/LICENSE-T3CODE.

// oxlint-disable effecttsgo/node-builtin-import -- pure synchronous ~/ expansion with no Effect context to yield Path from
import * as NodePath from "node:path";

// Spawned processes lack shell expansion and would treat literal ~/ paths as relative.
export function expandHomePath(value: string, home: string): string {
  if (!value) return value;
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return NodePath.join(home, value.slice(2));
  }
  return value;
}

const HOME_PATH_VARIABLES = new Set([
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "COPILOT_HOME",
  "GROK_HOME",
]);

export function expandHomeVariable(name: string, value: string, home: string): string {
  return HOME_PATH_VARIABLES.has(name) ? expandHomePath(value, home) : value;
}
