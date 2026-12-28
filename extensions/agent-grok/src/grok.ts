import type * as Provider from "@unblock/extension-threads/provider";
import {
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type ProviderAuthMethod,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@unblock/orchestration-contracts";
import { createModelCapabilities } from "@unblock/orchestration-shared/model";
import { AcpProviderCapabilities } from "@unblock/provider-acp/server/adapter";
import { makeProviderFailure } from "@unblock/provider-core/server/failure";
import { clampPercent, makeUsageLimits } from "@unblock/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export interface Chosen {
  readonly program: string;
  readonly launchArguments: string;
  readonly home: string;
}

export interface Probed {
  readonly version: string | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly installed?: boolean;
  readonly auth?: ServerProviderAuth;
  readonly usageLimits?: ServerProviderUsageLimits;
  readonly reason?: string;
}

export interface Identity {
  readonly id: ProviderInstanceId;
  readonly name: string;
  readonly accentColor?: string;
  readonly signIn?: Provider.SignInFolder;
}

export const DRIVER = ProviderDriverKind.make("grok");
export const INSTANCE = ProviderInstanceId.make("grok");

export const DEFAULT_IDENTITY: Identity = {
  id: INSTANCE,
  name: "Grok Build",
};

const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

export const capabilities: OrchestrationV2ProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  turns: {
    ...AcpProviderCapabilities.turns,
    supportsActiveSteering: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
};

export const splitLaunchArguments = (raw: string): ReadonlyArray<string> => {
  const args: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escape = false;
  for (const ch of raw) {
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) args.push(current);
  return args;
};

export function parseGrokModelsOutput(stdout: string): ReadonlyArray<ServerProviderModel> {
  const models: ServerProviderModel[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (
      !line ||
      line.startsWith("#") ||
      /^available models/iu.test(line) ||
      /^default model:/iu.test(line) ||
      /^you are not authenticated/iu.test(line)
    ) {
      continue;
    }
    const bulleted = /^[*•-]\s+/u.test(line);
    const indented = /^\s{2,}/u.test(rawLine);
    if (!bulleted && !indented) continue;
    const cleaned = line.replace(/^[*•-]\s*/u, "");
    const parts = cleaned.split(/\s{2,}|\t/u).map((part) => part.trim());
    const slug = parts[0]?.split(/\s+/u)[0]?.trim();
    if (!slug || !/^[a-zA-Z0-9._:/-]+$/u.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    const displayName =
      parts[1] && !/^\(.*\)$/u.test(parts[1])
        ? parts[1]
        : slug
            .split(/[-_]+/u)
            .map((word) => (word.length > 0 ? word[0]!.toUpperCase() + word.slice(1) : word))
            .join(" ");
    models.push({
      slug,
      name: displayName,
      isCustom: false,
      capabilities: EMPTY_CAPABILITIES,
    });
  }
  return models;
}

const isoOrUndefined = (raw: unknown): string | undefined => {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const dt = DateTime.make(raw.trim());
    if (Option.isSome(dt) && DateTime.toEpochMillis(dt.value) > 0) {
      return DateTime.formatIso(dt.value);
    }
  }
  return undefined;
};

const readUsedPercent = (entry: Record<string, unknown>): number | undefined => {
  for (const key of ["usedPercent", "used_percent", "percentUsed", "percent_used"]) {
    const val = entry[key];
    if (typeof val === "number" && Number.isFinite(val)) return clampPercent(val);
  }
  const util = entry.utilization;
  if (typeof util === "number" && Number.isFinite(util)) {
    return clampPercent(util <= 1 ? util * 100 : util);
  }
  const rem = entry.remaining_fraction ?? entry.remainingFraction;
  if (typeof rem === "number" && Number.isFinite(rem)) {
    return clampPercent((1 - rem) * 100);
  }
  const used = entry.used;
  const limit = entry.limit;
  if (
    typeof used === "number" &&
    typeof limit === "number" &&
    Number.isFinite(used) &&
    Number.isFinite(limit) &&
    limit > 0
  ) {
    return clampPercent((used / limit) * 100);
  }
  return undefined;
};

const kindOfWindow = (id: string, rawKind: unknown): ServerProviderUsageWindow["kind"] => {
  if (
    rawKind === "session" ||
    rawKind === "weekly" ||
    rawKind === "monthly" ||
    rawKind === "other"
  ) {
    return rawKind;
  }
  const lower = id.toLowerCase();
  if (lower.includes("week") || lower.includes("7d") || lower.includes("seven")) return "weekly";
  if (lower.includes("month") || lower.includes("30d")) return "monthly";
  if (
    lower.includes("session") ||
    lower.includes("5h") ||
    lower.includes("five") ||
    lower.includes("hour")
  ) {
    return "session";
  }
  return "other";
};

export function parseGrokUsageOutput(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const root = parsed as Record<string, unknown>;
  const windows: ServerProviderUsageWindow[] = [];

  const list = Array.isArray(root.windows)
    ? root.windows
    : Array.isArray(root.buckets)
      ? root.buckets
      : Array.isArray(root.limits)
        ? root.limits
        : undefined;

  if (list !== undefined) {
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const usedPercent = readUsedPercent(rec);
      if (usedPercent === undefined) continue;
      const id =
        typeof rec.id === "string" && rec.id.trim()
          ? rec.id.trim()
          : typeof rec.window === "string" && rec.window.trim()
            ? rec.window.trim()
            : `window-${windows.length}`;
      const label =
        typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : id;
      const resetsAt = isoOrUndefined(
        rec.resetsAt ?? rec.resets_at ?? rec.reset_time ?? rec.resetAt,
      );
      windows.push({
        id,
        kind: kindOfWindow(id, rec.kind),
        label,
        usedPercent,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
  } else {
    for (const [key, label] of [
      ["session", "Session"],
      ["five_hour", "Session"],
      ["weekly", "Weekly"],
      ["seven_day", "Weekly"],
      ["monthly", "Monthly"],
    ] as const) {
      const value = root[key];
      if (typeof value !== "object" || value === null) continue;
      const rec = value as Record<string, unknown>;
      const usedPercent = readUsedPercent(rec);
      if (usedPercent === undefined) continue;
      const resetsAt = isoOrUndefined(
        rec.resetsAt ?? rec.resets_at ?? rec.reset_time ?? rec.resetAt,
      );
      windows.push({
        id: key,
        kind: kindOfWindow(key, rec.kind),
        label,
        usedPercent,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      });
    }
  }

  return windows.length > 0 ? makeUsageLimits({ checkedAt, windows }) : undefined;
}

const QUOTA_PATTERN =
  /\b(?:resource_exhausted|quota_exhausted|quota reached|usage limit|rate limit|limit reached|http 429|status 429)\b/iu;
const RESETS_IN_PATTERN =
  /resets?\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|r)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/iu;
const ISO_RESET_PATTERN =
  /\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))\b/u;

export function parseResetAtFromText(text: string, nowMs: number = Date.now()): string | null {
  const iso = ISO_RESET_PATTERN.exec(text)?.[1];
  if (iso !== undefined) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > nowMs) return new Date(parsed).toISOString();
  }
  const match = RESETS_IN_PATTERN.exec(text);
  if (match !== null) {
    const days = Number(match[1] ?? 0);
    const hours = Number(match[2] ?? 0);
    const mins = Number(match[3] ?? 0);
    const secs = Number(match[4] ?? 0);
    const totalMs = (((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000;
    if (totalMs > 0) return new Date(nowMs + totalMs).toISOString();
  }
  return null;
}

function errorTextOf(cause: unknown): string {
  if (typeof cause === "string") return cause;
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null) {
    const rec = cause as Record<string, unknown>;
    for (const key of ["errorMessage", "message", "stderr"]) {
      if (typeof rec[key] === "string" && rec[key].trim().length > 0) return rec[key];
    }
  }
  return "";
}

export function classifyGrokPromptFailure(
  cause: unknown,
  nowMs: number = Date.now(),
): OrchestrationV2ProviderFailure {
  const text = errorTextOf(cause);
  if (QUOTA_PATTERN.test(text)) {
    return makeProviderFailure({
      cause,
      class: "usage_limit",
      retryable: false,
      resetAt: parseResetAtFromText(text, nowMs),
    });
  }
  return makeProviderFailure({
    cause,
    class: "provider_error",
  });
}

export const AUTH_METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "oauth",
    name: "Browser sign-in",
    description: "Sign in to Grok Build in your browser.",
    type: "agent",
  },
  {
    id: "device",
    name: "Device code",
    description: "Enter a one-time device code in your browser.",
    type: "agent",
  },
];

export const descriptorFor = (
  probed: Probed,
  identity: Identity = DEFAULT_IDENTITY,
): Provider.Descriptor => ({
  id: identity.id,
  name: identity.name,
  driver: DRIVER,
  capabilities,
  available: probed.reason === undefined,
  description: "xAI's Grok Build coding agent over ACP",
  ...(identity.accentColor === undefined ? {} : { accentColor: identity.accentColor }),
  ...(identity.signIn === undefined ? {} : { signIn: identity.signIn }),
  ...(probed.reason === undefined ? {} : { reason: probed.reason }),
  ...(probed.installed === undefined ? {} : { installed: probed.installed }),
  ...(probed.version === null ? {} : { version: probed.version }),
  ...(probed.auth === undefined ? {} : { auth: probed.auth }),
  canAuthenticate: true,
  canLogout: true,
  authMethods: AUTH_METHODS,
  models: probed.models,
  compactsContext: true,
  configPaths: [".grok/"],
  environment: ["GROK_", "XAI_"],
});

const runtime = Effect.promise(() => import("./runtime.ts"));

export const probe = (chosen: Chosen, folder: string, identity: Identity = DEFAULT_IDENTITY) =>
  Effect.flatMap(runtime, (loaded) =>
    Effect.map(loaded.probe(chosen, folder, identity), (result): Probed => result),
  );

export const adapterFor = (chosen: Chosen, identity: Identity = DEFAULT_IDENTITY) =>
  Effect.flatMap(runtime, (loaded) => loaded.adapterFor(chosen, identity));
