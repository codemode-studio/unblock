import type { MatchFilter } from "./model.ts";

const isMulti = (segment: string) => segment === "#" || segment === "**";

const matchSegments = (
  pattern: ReadonlyArray<string>,
  topic: ReadonlyArray<string>,
  pi: number,
  ti: number,
): boolean => {
  if (pi === pattern.length) return ti === topic.length;
  const seg = pattern[pi]!;
  if (isMulti(seg)) {
    if (pi === pattern.length - 1) return true;
    for (let next = ti; next <= topic.length; next++) {
      if (matchSegments(pattern, topic, pi + 1, next)) return true;
    }
    return false;
  }
  if (ti === topic.length) return false;
  if (seg === "*") {
    if (pi === pattern.length - 1) return true;
    return matchSegments(pattern, topic, pi + 1, ti + 1);
  }
  if (seg !== topic[ti]) return false;
  return matchSegments(pattern, topic, pi + 1, ti + 1);
};

export const matchesTopic = (pattern: string, topic: string): boolean => {
  if (pattern === "#" || pattern === "**" || pattern === "*") return topic.length > 0;
  if (pattern === topic) return true;
  return matchSegments(pattern.split("."), topic.split("."), 0, 0);
};

const readPath = (value: unknown, path: string): unknown => {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, path)) return record[path];
  const parts = path.split(".");
  let current: unknown = record;
  for (const part of parts) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
};

export const matchesPayload = (
  filter: MatchFilter | undefined,
  payload: Readonly<Record<string, unknown>>,
): boolean => {
  if (filter === undefined) return true;
  for (const [key, expected] of Object.entries(filter)) {
    if (readPath(payload, key) !== expected) return false;
  }
  return true;
};

export const matchesEvent = (
  event: { readonly topic: string; readonly payload: Readonly<Record<string, unknown>> },
  pattern?: string | undefined,
  filter?: MatchFilter | undefined,
): boolean => {
  if (pattern !== undefined && !matchesTopic(pattern, event.topic)) return false;
  return matchesPayload(filter, event.payload);
};
