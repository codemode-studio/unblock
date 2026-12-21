import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const UNIX_FALLBACK_SHELLS = [
  "/bin/zsh",
  "/bin/bash",
  "/opt/homebrew/bin/zsh",
  "/opt/homebrew/bin/bash",
  "/opt/homebrew/bin/fish",
  "/usr/local/bin/zsh",
  "/usr/local/bin/bash",
  "/usr/local/bin/fish",
  "/usr/bin/zsh",
  "/usr/bin/bash",
  "/usr/bin/fish",
  "/bin/sh",
] as const;

const WINDOWS_FALLBACK_SHELLS = ["pwsh.exe", "powershell.exe", "cmd.exe"] as const;

export interface ShellDiscoveryDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly readEtcShells?: () => string | null;
  readonly isExecutable?: (path: string) => boolean;
}

export function parseEtcShells(text: string): ReadonlyArray<string> {
  const out: Array<string> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    out.push(line);
  }
  return out;
}

const defaultReadEtcShells = (): string | null => {
  try {
    return NodeFS.readFileSync("/etc/shells", "utf8");
  } catch {
    return null;
  }
};

const defaultIsExecutable = (filePath: string): boolean => {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export function discoverShells(deps: ShellDiscoveryDeps = {}): ReadonlyArray<string> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const isExecutable = deps.isExecutable ?? defaultIsExecutable;
  const seen = new Set<string>();
  const shells: Array<string> = [];

  const add = (candidate: string | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    if (platform !== "win32" && !NodePath.isAbsolute(trimmed)) return;
    if (platform === "win32" && NodePath.isAbsolute(trimmed) && !isExecutable(trimmed)) return;
    if (platform !== "win32" && !isExecutable(trimmed)) return;
    seen.add(trimmed);
    shells.push(trimmed);
  };

  if (platform === "win32") {
    add(env.COMSPEC);
    for (const fallback of WINDOWS_FALLBACK_SHELLS) add(fallback);
    return shells;
  }

  add(env.SHELL);
  const etcText = (deps.readEtcShells ?? defaultReadEtcShells)();
  if (etcText !== null) {
    for (const entry of parseEtcShells(etcText)) add(entry);
  }
  for (const fallback of UNIX_FALLBACK_SHELLS) add(fallback);
  return shells;
}

export function shellOptionLabel(shellPath: string): string {
  const base = NodePath.basename(shellPath);
  return base && base !== shellPath ? `${base} (${shellPath})` : shellPath;
}
