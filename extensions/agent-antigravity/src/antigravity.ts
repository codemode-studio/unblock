import type * as Provider from "@unblock/extension-threads/provider";
import {
  defaultInstanceIdForDriver,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type ProviderAuthMethod,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProviderAuth,
  type ServerProviderModel,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@unblock/orchestration-contracts";
import {
  BUNDLED_MODEL_MANIFEST,
  type ModelManifestData,
  resolveProviderCatalog,
} from "@unblock/orchestration/provider/ModelManifest";
import { AcpProviderCapabilities } from "@unblock/provider-acp/server/adapter";
import { makeProviderFailure } from "@unblock/provider-core/server/failure";
import * as ModelCatalog from "@unblock/provider-core/server/ModelCatalog";
import { clampPercent, makeUsageLimits } from "@unblock/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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

export const DRIVER = ProviderDriverKind.make("antigravity");
export const INSTANCE = defaultInstanceIdForDriver(DRIVER);

export const DEFAULT_IDENTITY: Identity = {
  id: INSTANCE,
  name: "Antigravity",
};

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

/** The catalog a list of models gives, and those to offer when the program cannot be asked. */
export const catalogIn = (manifest: ModelManifestData) => {
  const catalog = resolveProviderCatalog(manifest, DRIVER) ?? undefined;
  const models: ReadonlyArray<ServerProviderModel> =
    catalog === undefined
      ? []
      : catalog.models
          .filter((entry) => entry.status === "current")
          .map((entry) => ModelCatalog.catalogServerModel(catalog, entry));
  return { catalog, models };
};
export type Catalog = ReturnType<typeof catalogIn>;

export const BUNDLED = catalogIn(BUNDLED_MODEL_MANIFEST);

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

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});

const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));

const WINDOW_META: Record<
  string,
  {
    readonly kind: ServerProviderUsageWindow["kind"];
    readonly label: string;
    readonly mins: number;
  }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

export function parseAntigravityUsageOutput(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return undefined;
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of decoded.value.command.data.groups) {
    for (const bucket of group.buckets ?? []) {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const meta = WINDOW_META[bucket.window ?? ""];
      const reset = DateTime.make(bucket.reset_time ?? "");
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: meta?.kind ?? "other",
        label: `${group.name?.trim() || "Antigravity"} · ${meta?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(meta === undefined ? {} : { windowDurationMins: meta.mins }),
      });
    }
  }
  return windows.length > 0 ? makeUsageLimits({ checkedAt, windows }) : undefined;
}

const QUOTA_PATTERN =
  /\b(?:resource_exhausted|quota_exhausted|quota reached|usage limit|rate limit|http 429|code 429)\b/iu;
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

export function classifyAntigravityPromptFailure(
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
    id: "oauth-personal",
    name: "Google account",
    description: "Sign in with your Google account.",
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
  description: "Google's Antigravity coding agent over ACP",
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
  configPaths: [".gemini/"],
  environment: ["AGY_", "GEMINI_"],
});

const runtime = Effect.promise(() => import("./runtime.ts"));

export const probe = (
  chosen: Chosen,
  folder: string,
  identity: Identity = DEFAULT_IDENTITY,
  known?: Catalog,
) =>
  Effect.flatMap(runtime, (loaded) =>
    Effect.map(loaded.probe(chosen, folder, identity, known), (result): Probed => result),
  );

export const adapterFor = (chosen: Chosen, identity: Identity = DEFAULT_IDENTITY) =>
  Effect.flatMap(runtime, (loaded) => loaded.adapterFor(chosen, identity));
