import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import type { Secrets } from "@unblock/sdk";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Trigger from "./trigger.ts";

export const MAX_BODY_BYTES = 256 * 1024;
const MAX_DEDUPE_PER_TRIGGER = 1_000;
const MAX_FILTERS = 16;
const MAX_HEADER_VALUES = 32;
const READY_WAIT_MS = 5_000;
const MAX_CONNECTIONS = 64;
const MAX_HANDLERS = 16;
const HEADERS_WITHIN_MS = 10_000;
const REQUEST_WITHIN_MS = 30_000;
const IDLE_CLOSE_MS = 5_000;

const ALLOWED_FIELDS = new Set([
  "id",
  "kind",
  "signature",
  "headers",
  "match",
  "idempotencyHeader",
]);

const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
]);

const DEFAULT_IDEMPOTENCY_HEADERS = [
  "x-github-delivery",
  "x-webhook-id",
  "webhook-id",
  "idempotency-key",
] as const;

export const WebhookSignature = Schema.Struct({
  header: Schema.String,
  prefix: Schema.String,
  encoding: Schema.Literals(["hex", "base64"]),
});
export type WebhookSignature = typeof WebhookSignature.Type;

export interface EndpointInfo {
  readonly automationId: string;
  readonly triggerId: string;
  readonly listening: boolean;
  readonly url: string | null;
  readonly path: string;
  readonly token: string;
  readonly hasSigningSecret: boolean;
  readonly signature: WebhookSignature | null;
  readonly error: string | null;
}

type ListenerState =
  | { readonly status: "idle" }
  | { readonly status: "starting" }
  | { readonly status: "listening"; readonly host: string; readonly port: number }
  | { readonly status: "failed"; readonly error: string };

const invalid = (message: string) => Effect.fail(new Trigger.Invalid({ message }));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isHeaderName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim() === value &&
  value.length >= 1 &&
  value.length <= 128 &&
  /^[a-zA-Z0-9-]+$/.test(value);

const checkSignature = Effect.fnUntraced(function* (
  raw: unknown,
): Effect.fn.Return<WebhookSignature, Trigger.Invalid> {
  if (!isRecord(raw)) {
    return yield* invalid(
      "signature must be an object with header, and optional prefix and encoding.",
    );
  }
  for (const key of Object.keys(raw)) {
    if (key !== "header" && key !== "prefix" && key !== "encoding") {
      return yield* invalid(
        `Unknown signature field ${key}. Allowed fields are header, prefix and encoding.`,
      );
    }
  }
  if (!isHeaderName(raw.header)) {
    return yield* invalid(
      "signature.header must be an HTTP header name such as x-hub-signature-256.",
    );
  }
  const prefix = raw.prefix ?? "";
  if (typeof prefix !== "string" || prefix.length > 64) {
    return yield* invalid("signature.prefix must be a string up to 64 characters.");
  }
  const encoding = raw.encoding ?? "hex";
  if (encoding !== "hex" && encoding !== "base64") {
    return yield* invalid("signature.encoding must be hex or base64.");
  }
  return {
    header: raw.header.toLowerCase(),
    prefix,
    encoding,
  };
});

const checkHeaders = Effect.fnUntraced(function* (
  raw: unknown,
): Effect.fn.Return<Record<string, ReadonlyArray<string>>, Trigger.Invalid> {
  if (!isRecord(raw)) {
    return yield* invalid("headers must be an object mapping header names to expected values.");
  }
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > MAX_FILTERS) {
    return yield* invalid(`headers must have between 1 and ${MAX_FILTERS} entries.`);
  }
  const kept: Record<string, ReadonlyArray<string>> = {};
  for (const [name, value] of entries) {
    if (!isHeaderName(name)) {
      return yield* invalid(`Invalid header filter name ${name}.`);
    }
    const lower = name.toLowerCase();
    if (SENSITIVE_HEADERS.has(lower)) {
      return yield* invalid(`Header filter cannot inspect sensitive header ${lower}.`);
    }
    if (typeof value === "string") {
      if (value.length === 0 || value.length > 256) {
        return yield* invalid(`Header filter ${name} value must be 1 to 256 characters.`);
      }
      kept[lower] = [value];
    } else if (Array.isArray(value)) {
      if (value.length === 0 || value.length > MAX_HEADER_VALUES) {
        return yield* invalid(`Header filter ${name} must have 1 to ${MAX_HEADER_VALUES} values.`);
      }
      const list: Array<string> = [];
      for (const item of value) {
        if (typeof item !== "string" || item.length === 0 || item.length > 256) {
          return yield* invalid(
            `Header filter ${name} values must be strings of 1 to 256 characters.`,
          );
        }
        list.push(item);
      }
      kept[lower] = list;
    } else {
      return yield* invalid(`Header filter ${name} must be a string or array of strings.`);
    }
  }
  return kept;
});

const checkMatch = Effect.fnUntraced(function* (
  raw: unknown,
): Effect.fn.Return<Record<string, string | number | boolean>, Trigger.Invalid> {
  if (!isRecord(raw)) {
    return yield* invalid(
      "match must be an object mapping dot-paths to string, number or boolean values.",
    );
  }
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > MAX_FILTERS) {
    return yield* invalid(`match must have between 1 and ${MAX_FILTERS} entries.`);
  }
  const kept: Record<string, string | number | boolean> = {};
  for (const [path, value] of entries) {
    if (path.length === 0 || path.length > 128 || path.trim() !== path) {
      return yield* invalid(`Invalid match path ${path}.`);
    }
    const segments = path.split(".");
    if (segments.some((seg) => seg.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(seg))) {
      return yield* invalid(`Match path ${path} has an invalid segment.`);
    }
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      return yield* invalid(`Match value for ${path} must be a string, number or boolean.`);
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      return yield* invalid(`Match value for ${path} must be a finite number.`);
    }
    kept[path] = value;
  }
  return kept;
});

export const check = Effect.fnUntraced(function* (
  trigger: Trigger.Trigger,
): Effect.fn.Return<Trigger.Trigger, Trigger.Invalid> {
  for (const [key, value] of Object.entries(trigger)) {
    if (value !== undefined && !ALLOWED_FIELDS.has(key)) {
      return yield* invalid(
        `Unknown webhook trigger field ${key}. Allowed fields are signature, headers, match and idempotencyHeader.`,
      );
    }
  }
  const kept: Record<string, Schema.Json> = { id: trigger.id, kind: trigger.kind };
  let parsedSignature: WebhookSignature | undefined;
  if (trigger.signature !== undefined) {
    parsedSignature = yield* checkSignature(trigger.signature);
    kept.signature = parsedSignature;
  }
  if (trigger.headers !== undefined) {
    kept.headers = yield* checkHeaders(trigger.headers);
  }
  if (trigger.match !== undefined) {
    kept.match = yield* checkMatch(trigger.match);
  }
  if (trigger.idempotencyHeader !== undefined) {
    if (!isHeaderName(trigger.idempotencyHeader)) {
      return yield* invalid(
        "idempotencyHeader must be an HTTP header name such as x-github-delivery.",
      );
    }
    const lower = trigger.idempotencyHeader.toLowerCase();
    if (SENSITIVE_HEADERS.has(lower) || parsedSignature?.header === lower) {
      return yield* invalid(`idempotencyHeader cannot use sensitive or signature header ${lower}.`);
    }
    kept.idempotencyHeader = lower;
  }
  return kept as Trigger.Trigger;
});

const secretKey = (automationId: string, triggerId: string, kind: "token" | "hmac") => {
  const hash = NodeCrypto.createHash("sha256")
    .update(`${automationId}:${triggerId}`)
    .digest("hex")
    .slice(0, 32);
  return `wh.${hash}.${kind}`;
};

const routeKey = (automationId: string, triggerId: string) => `${automationId}/${triggerId}`;

const constantTimeEqual = (left: string, right: string) => {
  const a = NodeCrypto.createHash("sha256").update(left).digest();
  const b = NodeCrypto.createHash("sha256").update(right).digest();
  return NodeCrypto.timingSafeEqual(a, b);
};

const verifyHmac = (
  signature: WebhookSignature,
  secret: string,
  headers: Readonly<Record<string, string>>,
  body: Buffer,
) => {
  const received = headers[signature.header];
  if (typeof received !== "string") return false;
  const trimmed = received.trim();
  if (
    signature.prefix !== "" &&
    !trimmed.toLowerCase().startsWith(signature.prefix.toLowerCase())
  ) {
    return false;
  }
  const encoded = trimmed.slice(signature.prefix.length);
  let candidate: Buffer;
  if (signature.encoding === "hex") {
    if (encoded.length === 0 || encoded.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(encoded)) {
      return false;
    }
    candidate = Buffer.from(encoded, "hex");
  } else {
    if (encoded.length === 0) return false;
    candidate = Buffer.from(encoded, "base64");
  }
  const expected = NodeCrypto.createHmac("sha256", secret).update(body).digest();
  if (candidate.length !== expected.length) return false;
  return NodeCrypto.timingSafeEqual(candidate, expected);
};

const decodeSignature = Schema.decodeUnknownOption(WebhookSignature);

const signatureOf = (trigger: Trigger.Trigger): WebhookSignature | null => {
  if (trigger.signature === undefined) return null;
  const parsed = decodeSignature(trigger.signature);
  return Option.isSome(parsed) ? parsed.value : null;
};

const formatUrl = (host: string, port: number, path: string) => {
  const displayHost =
    host === "0.0.0.0"
      ? "127.0.0.1"
      : host === "::"
        ? "[::1]"
        : host.includes(":")
          ? `[${host}]`
          : host;
  return `http://${displayHost}:${port}${path}`;
};

const normalizeHeaders = (raw: NodeHttp.IncomingHttpHeaders): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
};

const lookupPath = (root: unknown, path: string): unknown => {
  let current: unknown = root;
  for (const segment of path.split(".")) {
    if (FORBIDDEN_PATH_SEGMENTS.has(segment)) return undefined;
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
};

const matchesFilters = (
  trigger: Trigger.Trigger,
  headers: Readonly<Record<string, string>>,
  body: unknown,
): boolean => {
  if (isRecord(trigger.headers)) {
    for (const [name, expected] of Object.entries(trigger.headers)) {
      const actual = headers[name.toLowerCase()];
      if (actual === undefined) return false;
      if (Array.isArray(expected)) {
        if (!expected.includes(actual)) return false;
      } else if (actual !== expected) {
        return false;
      }
    }
  }
  if (isRecord(trigger.match)) {
    for (const [path, expected] of Object.entries(trigger.match)) {
      if (lookupPath(body, path) !== expected) return false;
    }
  }
  return true;
};

const normalizeDeliveryId = (raw: string): string => {
  const trimmed = raw.trim();
  if (trimmed.length <= 128) return trimmed;
  return `sha256:${NodeCrypto.createHash("sha256").update(trimmed).digest("hex")}`;
};

const deliveryIdOf = (
  trigger: Trigger.Trigger,
  headers: Readonly<Record<string, string>>,
): string | undefined => {
  const custom =
    typeof trigger.idempotencyHeader === "string"
      ? headers[trigger.idempotencyHeader.toLowerCase()]
      : undefined;
  if (custom !== undefined && custom.trim().length > 0) return normalizeDeliveryId(custom);
  for (const name of DEFAULT_IDEMPOTENCY_HEADERS) {
    const value = headers[name];
    if (value !== undefined && value.trim().length > 0) return normalizeDeliveryId(value);
  }
  return undefined;
};

const scrubHeaders = (
  headers: Readonly<Record<string, string>>,
  signature: WebhookSignature | null,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADERS.has(key)) continue;
    if (signature !== null && key === signature.header) continue;
    out[key] = value;
  }
  return out;
};

const scrubQuery = (params: URLSearchParams): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of params.entries()) {
    if (key.toLowerCase() === "token") continue;
    out[key] = value;
  }
  return out;
};

const readBody = (req: NodeHttp.IncomingMessage): Promise<Buffer | "too_large"> =>
  new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        req.pause();
        resolve("too_large");
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });

const sendJson = (
  res: NodeHttp.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
};

export interface WebhookService {
  readonly descriptor: Trigger.Descriptor;
  readonly implementation: Trigger.Implementation;
  readonly endpoint: (options: {
    readonly automationId: string;
    readonly triggerId: string;
    readonly enabled: boolean;
    readonly trigger: Trigger.Trigger;
    readonly rotateToken?: boolean | undefined;
    readonly signingSecret?: string | null | undefined;
  }) => Effect.Effect<EndpointInfo, Secrets.SecretsUnavailable>;
  readonly cleanup: (
    automationId: string,
    triggerId: string,
  ) => Effect.Effect<void, Secrets.SecretsUnavailable>;
  readonly resetCredentials: (
    automationId: string,
    triggerId: string,
  ) => Effect.Effect<void, Secrets.SecretsUnavailable>;
}

export const make = Effect.fnUntraced(function* (options: {
  readonly secrets: Secrets.Secrets["Service"];
  readonly bind: Effect.Effect<{ readonly host: string; readonly port: number }>;
  readonly bindChanges?: Stream.Stream<void> | undefined;
}): Effect.fn.Return<WebhookService> {
  const armedMap = yield* SubscriptionRef.make<ReadonlyMap<string, Trigger.Armed>>(new Map());
  const state = yield* SubscriptionRef.make<ListenerState>({ status: "idle" });
  const secretLock = yield* Semaphore.make(1);
  const dedupe = new Map<string, Set<string>>();
  const inFlight = new Map<string, Map<string, Deferred.Deferred<"committed" | "released">>>();
  const revisions = new Map<string, number>();

  const releaseAllInFlight = (key: string) => {
    const map = inFlight.get(key);
    if (map === undefined) return;
    inFlight.delete(key);
    for (const waiter of map.values()) {
      Deferred.doneUnsafe(waiter, Exit.succeed("released"));
    }
  };

  const bumpRevision = (key: string) => {
    revisions.set(key, (revisions.get(key) ?? 0) + 1);
  };
  const revisionOf = (key: string) => revisions.get(key) ?? 0;

  const isDuplicate = (key: string, deliveryId: string): boolean => {
    const seen = dedupe.get(key);
    return seen !== undefined && seen.has(deliveryId);
  };

  const commitDelivery = (key: string, deliveryId: string) => {
    let seen = dedupe.get(key);
    if (seen === undefined) {
      seen = new Set();
      dedupe.set(key, seen);
    }
    seen.add(deliveryId);
    if (seen.size > MAX_DEDUPE_PER_TRIGGER) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  };

  const ensureTokenLocked = (automationId: string, triggerId: string, rotate = false) =>
    Effect.gen(function* () {
      const key = secretKey(automationId, triggerId, "token");
      if (!rotate) {
        const existing = yield* options.secrets.get(key);
        if (existing !== undefined && existing.length > 0) return existing;
      }
      const fresh = NodeCrypto.randomBytes(32).toString("base64url");
      yield* options.secrets.set(key, fresh);
      return fresh;
    });

  const ensureToken = (automationId: string, triggerId: string, rotate = false) =>
    secretLock.withPermit(ensureTokenLocked(automationId, triggerId, rotate));

  const handleRequest = (
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
    fire: (firing: Trigger.Firing) => Effect.Effect<void>,
  ) =>
    Effect.gen(function* () {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Webhooks accept POST requests only." }, { allow: "POST" });
        return;
      }
      const parsedUrl = URL.parse(req.url ?? "/", "http://127.0.0.1");
      if (parsedUrl === null) {
        sendJson(res, 400, { error: "The request's URL is not valid." });
        return;
      }
      const segments = parsedUrl.pathname.split("/").filter((seg) => seg.length > 0);
      const [, rawAutomationId, rawTriggerId] = segments;
      if (
        segments.length !== 3 ||
        segments[0] !== "webhooks" ||
        rawAutomationId === undefined ||
        rawTriggerId === undefined
      ) {
        sendJson(res, 404, { error: "Not found." });
        return;
      }
      let automationId: string;
      let triggerId: string;
      try {
        automationId = decodeURIComponent(rawAutomationId);
        triggerId = decodeURIComponent(rawTriggerId);
      } catch {
        sendJson(res, 404, { error: "Not found." });
        return;
      }
      const key = routeKey(automationId, triggerId);
      const current = (yield* SubscriptionRef.get(armedMap)).get(key);
      if (current === undefined) {
        sendJson(res, 404, { error: "Webhook endpoint is not active." });
        return;
      }
      const authRevision = revisionOf(key);
      const headers = normalizeHeaders(req.headers);
      const authHeader = headers.authorization ?? "";
      const bearer = /^Bearer\s+(\S+)$/i.exec(authHeader)?.[1];
      const queryToken = parsedUrl.searchParams.get("token") ?? undefined;
      const providedToken = bearer ?? queryToken;
      const expectedToken = yield* options.secrets
        .get(secretKey(automationId, triggerId, "token"))
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        providedToken === undefined ||
        expectedToken === undefined ||
        !constantTimeEqual(providedToken, expectedToken)
      ) {
        sendJson(
          res,
          401,
          { error: "Missing or invalid webhook token." },
          { "www-authenticate": "Bearer" },
        );
        return;
      }

      const rawBody = yield* Effect.tryPromise({
        try: () => readBody(req),
        catch: () => "read_error" as const,
      }).pipe(Effect.catch(() => Effect.succeed("read_error" as const)));
      if (rawBody === "too_large") {
        sendJson(
          res,
          413,
          { error: `Webhook body exceeds ${MAX_BODY_BYTES} bytes.` },
          { connection: "close" },
        );
        return;
      }
      if (rawBody === "read_error") {
        sendJson(res, 400, { error: "Could not read webhook body." });
        return;
      }

      const signature = signatureOf(current.trigger);
      if (signature !== null) {
        const hmacSecret = yield* options.secrets
          .get(secretKey(automationId, triggerId, "hmac"))
          .pipe(Effect.orElseSucceed(() => undefined));
        if (hmacSecret === undefined || hmacSecret.length === 0) {
          sendJson(res, 401, { error: "Webhook signing secret is not configured." });
          return;
        }
        if (!verifyHmac(signature, hmacSecret, headers, rawBody)) {
          sendJson(res, 401, { error: "Invalid webhook signature." });
          return;
        }
      }

      const contentType = (headers["content-type"] ?? "").toLowerCase();
      let parsedBody: Schema.Json;
      if (rawBody.length === 0) {
        parsedBody = null;
      } else if (contentType.includes("json")) {
        try {
          parsedBody = JSON.parse(rawBody.toString("utf8")) as Schema.Json;
        } catch {
          sendJson(res, 400, { error: "Webhook body is not valid JSON." });
          return;
        }
      } else {
        parsedBody = rawBody.toString("utf8");
      }

      if (!matchesFilters(current.trigger, headers, parsedBody)) {
        sendJson(res, 202, { accepted: false, filtered: true });
        return;
      }

      const scrubbedHeaders = scrubHeaders(headers, signature);
      const deliveryId = deliveryIdOf(current.trigger, scrubbedHeaders);
      const scrubbedQuery = scrubQuery(parsedUrl.searchParams);
      const data: Record<string, Schema.Json> = {
        method: "POST",
        path: `/webhooks/${automationId}/${triggerId}`,
        ...(deliveryId === undefined ? {} : { deliveryId }),
        headers: scrubbedHeaders,
        ...(Object.keys(scrubbedQuery).length > 0 ? { query: scrubbedQuery } : {}),
        body: parsedBody,
      };

      for (;;) {
        if (deliveryId !== undefined) {
          const preCheck = yield* secretLock.withPermit(
            Effect.sync(() => {
              if (isDuplicate(key, deliveryId)) return { kind: "duplicate" as const };
              const waiter = inFlight.get(key)?.get(deliveryId);
              if (waiter !== undefined) return { kind: "wait" as const, waiter };
              return { kind: "proceed" as const };
            }),
          );
          if (preCheck.kind === "duplicate") {
            sendJson(res, 200, { accepted: true, duplicate: true, automationId, triggerId });
            return;
          }
          if (preCheck.kind === "wait") {
            const prior = yield* Deferred.await(preCheck.waiter);
            if (prior === "committed") {
              sendJson(res, 200, { accepted: true, duplicate: true, automationId, triggerId });
              return;
            }
            continue;
          }
        }

        const dispatch: {
          outcome: "accepted" | "duplicate" | "in-flight" | "rejected";
          waiter?: Deferred.Deferred<"committed" | "released">;
          reservedWaiter?: Deferred.Deferred<"committed" | "released">;
        } = { outcome: "rejected" };
        yield* fire({
          automationId,
          triggerId,
          expectedTrigger: current.trigger,
          verifyDispatch: () =>
            secretLock.withPermit(
              Effect.gen(function* () {
                const stillArmed = (yield* SubscriptionRef.get(armedMap)).get(key);
                if (stillArmed === undefined || revisionOf(key) !== authRevision) {
                  dispatch.outcome = "rejected";
                  return false;
                }
                if (deliveryId !== undefined) {
                  if (isDuplicate(key, deliveryId)) {
                    dispatch.outcome = "duplicate";
                    return false;
                  }
                  let activeMap = inFlight.get(key);
                  const existingWaiter = activeMap?.get(deliveryId);
                  if (existingWaiter !== undefined) {
                    dispatch.outcome = "in-flight";
                    dispatch.waiter = existingWaiter;
                    return false;
                  }
                  if (activeMap === undefined) {
                    activeMap = new Map();
                    inFlight.set(key, activeMap);
                  }
                  const waiter = Deferred.makeUnsafe<"committed" | "released">();
                  activeMap.set(deliveryId, waiter);
                  dispatch.reservedWaiter = waiter;
                }
                dispatch.outcome = "accepted";
                return true;
              }),
            ),
          ...(deliveryId === undefined ? {} : { eventKey: `webhook:${deliveryId}` }),
          data,
        }).pipe(
          Effect.onExit((exit) => {
            const waiter = dispatch.reservedWaiter;
            if (waiter === undefined || deliveryId === undefined) return Effect.void;
            return secretLock.withPermit(
              Effect.sync(() => {
                const activeMap = inFlight.get(key);
                if (activeMap?.get(deliveryId) === waiter) {
                  activeMap.delete(deliveryId);
                  if (activeMap.size === 0) inFlight.delete(key);
                }
                if (Exit.isSuccess(exit) && dispatch.outcome === "accepted") {
                  commitDelivery(key, deliveryId);
                  Deferred.doneUnsafe(waiter, Exit.succeed("committed"));
                } else {
                  Deferred.doneUnsafe(waiter, Exit.succeed("released"));
                }
              }),
            );
          }),
        );
        if (dispatch.outcome === "in-flight" && dispatch.waiter !== undefined) {
          const prior = yield* Deferred.await(dispatch.waiter);
          if (prior === "committed") {
            sendJson(res, 200, { accepted: true, duplicate: true, automationId, triggerId });
            return;
          }
          continue;
        }
        if (dispatch.outcome === "duplicate") {
          sendJson(res, 200, { accepted: true, duplicate: true, automationId, triggerId });
          return;
        }
        if (dispatch.outcome !== "accepted") {
          sendJson(res, 401, {
            error: "Webhook configuration changed while request was in flight.",
          });
          return;
        }
        sendJson(res, 202, { accepted: true, automationId, triggerId });
        return;
      }
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          if (!res.headersSent) {
            sendJson(res, 500, { error: `Webhook handler error: ${String(defect)}` });
          }
        }),
      ),
    );

  const serveOnce = (fire: (firing: Trigger.Firing) => Effect.Effect<void>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { host, port } = yield* options.bind;
        const requestFibers = yield* FiberSet.make<void>();
        const runRequest = yield* FiberSet.runtime(requestFibers)<never>();
        yield* SubscriptionRef.set(state, { status: "starting" });
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server, string>((resume) => {
            let handling = 0;
            const created = NodeHttp.createServer(
              {
                headersTimeout: HEADERS_WITHIN_MS,
                requestTimeout: REQUEST_WITHIN_MS,
                keepAliveTimeout: IDLE_CLOSE_MS,
                connectionsCheckingInterval: IDLE_CLOSE_MS,
              },
              (req, res) => {
                if (handling >= MAX_HANDLERS) {
                  sendJson(
                    res,
                    503,
                    { error: "Too many webhooks are being handled. Send it again shortly." },
                    { "retry-after": "1", connection: "close" },
                  );
                  return;
                }
                handling += 1;
                runRequest(
                  Effect.ensuring(
                    handleRequest(req, res, fire),
                    Effect.sync(() => {
                      handling -= 1;
                    }),
                  ),
                );
              },
            );
            created.maxConnections = MAX_CONNECTIONS;
            const onError = (error: Error) => {
              created.off("listening", onListening);
              resume(Effect.fail(error.message));
            };
            const onListening = () => {
              created.off("error", onError);
              resume(Effect.succeed(created));
            };
            created.once("error", onError);
            created.once("listening", onListening);
            created.listen(port, host);
          }),
          (created) =>
            Effect.sync(() => {
              if (created.listening) created.close();
              created.closeAllConnections();
            }).pipe(Effect.andThen(SubscriptionRef.set(state, { status: "idle" }))),
        );
        const addr = server.address();
        const boundPort = typeof addr === "object" && addr !== null ? addr.port : port;
        const boundHost = typeof addr === "object" && addr !== null ? addr.address : host;
        yield* SubscriptionRef.set(state, {
          status: "listening",
          host: boundHost,
          port: boundPort,
        });
        yield* Effect.logDebug("Webhook listener started").pipe(
          Effect.annotateLogs({ host: boundHost, port: boundPort }),
        );
        return yield* Effect.never;
      }),
    ).pipe(
      Effect.catch((error) =>
        SubscriptionRef.set(state, { status: "failed", error }).pipe(
          Effect.andThen(Effect.logWarning(`Webhook listener failed: ${error}`)),
          Effect.andThen(Effect.never),
        ),
      ),
    );

  const implementation: Trigger.Implementation = {
    check,
    follow: (armed, fire) =>
      Effect.gen(function* () {
        const activeSignal = armed.pipe(
          Stream.tap((list) =>
            Effect.gen(function* () {
              const previous = yield* SubscriptionRef.get(armedMap);
              const next = new Map<string, Trigger.Armed>();
              for (const each of list) {
                const key = routeKey(each.automationId, each.trigger.id);
                next.set(key, each);
                const before = previous.get(key);
                if (
                  before === undefined ||
                  JSON.stringify(before.trigger) !== JSON.stringify(each.trigger)
                ) {
                  bumpRevision(key);
                }
                yield* ensureToken(each.automationId, each.trigger.id).pipe(
                  Effect.catch(() => Effect.void),
                );
              }
              for (const oldKey of previous.keys()) {
                if (!next.has(oldKey)) bumpRevision(oldKey);
              }
              yield* SubscriptionRef.set(armedMap, next);
            }),
          ),
          Stream.map((list) => list.length > 0),
          Stream.changes,
        );
        const configRebinds = options.bindChanges ?? Stream.empty;
        const triggerStream = activeSignal.pipe(
          Stream.switchMap((any) =>
            any
              ? Stream.concat(Stream.make(true), configRebinds.pipe(Stream.map(() => true)))
              : Stream.make(false),
          ),
        );
        yield* triggerStream.pipe(
          Stream.switchMap((listen) =>
            listen ? Stream.fromEffect(serveOnce(fire)) : Stream.empty,
          ),
          Stream.runDrain,
          Effect.forkScoped,
        );
      }),
  };

  const waitListening = SubscriptionRef.changes(state).pipe(
    Stream.filter(
      (current): current is Extract<ListenerState, { status: "listening" | "failed" }> =>
        current.status === "listening" || current.status === "failed",
    ),
    Stream.runHead,
    Effect.timeoutOption(READY_WAIT_MS),
    Effect.map(Option.flatten),
  );

  const endpoint: WebhookService["endpoint"] = (input) =>
    Effect.gen(function* () {
      const { token, hmac } = yield* secretLock.withPermit(
        Effect.gen(function* () {
          const rKey = routeKey(input.automationId, input.triggerId);
          const resolvedToken = yield* ensureTokenLocked(
            input.automationId,
            input.triggerId,
            input.rotateToken === true,
          );
          if (input.rotateToken === true) bumpRevision(rKey);
          const hmacKey = secretKey(input.automationId, input.triggerId, "hmac");
          if (input.signingSecret === null) {
            yield* options.secrets.remove(hmacKey);
            bumpRevision(rKey);
          } else if (input.signingSecret !== undefined) {
            yield* options.secrets.set(hmacKey, input.signingSecret);
            bumpRevision(rKey);
          }
          const resolvedHmac = yield* options.secrets.get(hmacKey);
          return { token: resolvedToken, hmac: resolvedHmac };
        }),
      );
      let current = yield* SubscriptionRef.get(state);
      if (input.enabled) {
        const key = routeKey(input.automationId, input.triggerId);
        if (!(yield* SubscriptionRef.get(armedMap)).has(key)) {
          yield* SubscriptionRef.changes(armedMap).pipe(
            Stream.filter((map) => map.has(key)),
            Stream.runHead,
            Effect.timeoutOption(READY_WAIT_MS),
          );
        }
        current = yield* SubscriptionRef.get(state);
        if (current.status === "idle" || current.status === "starting") {
          const settled = yield* waitListening;
          if (Option.isSome(settled)) current = settled.value;
        }
      }
      const path = `/webhooks/${encodeURIComponent(input.automationId)}/${encodeURIComponent(input.triggerId)}`;
      const listening = input.enabled && current.status === "listening";
      const url =
        input.enabled && current.status === "listening"
          ? formatUrl(current.host, current.port, path)
          : null;
      const error = current.status === "failed" ? current.error : null;
      return {
        automationId: input.automationId,
        triggerId: input.triggerId,
        listening,
        url,
        path,
        token,
        hasSigningSecret: hmac !== undefined && hmac.length > 0,
        signature: signatureOf(input.trigger),
        error,
      };
    });

  const cleanup: WebhookService["cleanup"] = (automationId, triggerId) =>
    secretLock.withPermit(
      Effect.gen(function* () {
        const rKey = routeKey(automationId, triggerId);
        bumpRevision(rKey);
        dedupe.delete(rKey);
        releaseAllInFlight(rKey);
        yield* options.secrets.remove(secretKey(automationId, triggerId, "token"));
        yield* options.secrets.remove(secretKey(automationId, triggerId, "hmac"));
      }),
    );

  const resetCredentials: WebhookService["resetCredentials"] = (automationId, triggerId) =>
    secretLock.withPermit(
      Effect.gen(function* () {
        const rKey = routeKey(automationId, triggerId);
        bumpRevision(rKey);
        dedupe.delete(rKey);
        releaseAllInFlight(rKey);
        yield* ensureTokenLocked(automationId, triggerId, true);
        yield* options.secrets.remove(secretKey(automationId, triggerId, "hmac"));
      }),
    );

  return {
    descriptor: {
      kind: "webhook",
      title: "Webhook",
      when: "When a webhook arrives",
      description:
        "Runs when an authenticated HTTP POST arrives at this automation's loopback webhook endpoint, with optional HMAC-SHA256 verification and header/body filters.",
      icon: "link",
      fields: [
        {
          name: "idempotencyHeader",
          label: "Idempotency header",
          kind: "text",
          placeholder: "X-Delivery-Id (optional)",
        },
      ],
    },
    implementation,
    endpoint,
    cleanup,
    resetCredentials,
  };
});
