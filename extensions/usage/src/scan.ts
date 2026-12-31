import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePathService from "@effect/platform-node/NodePath";
import type { UsageBucket } from "@unblock/orchestration-contracts/usage";
import {
  decodeAntigravityUsageCache,
  encodeAntigravityUsageCache,
  makeAntigravityUsageCache,
  readAntigravityUsage,
} from "@unblock/orchestration/provider/Drivers/antigravityUsageReader";
import { claudeUsageFormat } from "@unblock/orchestration/provider/Drivers/claudeUsage";
import { codexUsageFormat } from "@unblock/orchestration/provider/Drivers/codexUsage";
import { grokUsageFormat } from "@unblock/orchestration/usage/grokTranscriptUsage";
import {
  makeUsageDayFormatter,
  mergeUsageCopies,
  UsageAggregator,
} from "@unblock/orchestration/usage/usageAggregation";
import {
  listTranscriptFiles,
  readTranscriptRecords,
} from "@unblock/orchestration/usage/usageTranscriptReader";
import type { TranscriptUsageFormat, UsageRecord } from "@unblock/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { Descriptor } from "./history.ts";
import { PERIODS, type Read, type Row } from "./model.ts";
import { prices } from "./prices.ts";
import * as Saved from "./saved.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MOST_DAYS = PERIODS["90d"];
/** A day more on each side, for time zones. */
const KEPT_MS = (MOST_DAYS + 2) * DAY_MS;
const FILES_AT_ONCE = 2;

const transcripts: Record<
  Exclude<Descriptor["format"], "antigravity">,
  { readonly format: TranscriptUsageFormat<unknown>; readonly fileName?: string }
> = {
  claude: { format: claudeUsageFormat },
  codex: { format: codexUsageFormat },
  grok: { format: grokUsageFormat, fileName: "updates.jsonl" },
};

export interface ScanInput {
  readonly agents: ReadonlyArray<Descriptor>;
  /** The extension's own folder, for what was read before and the prices. */
  readonly saved: string;
  readonly timeZone: string;
  readonly now: number;
}

/** Everything `usage.read` answers from: the days and the hours of the last one. */
export interface Scan {
  readonly days: Pick<Read, "starts" | "rows">;
  readonly hours: Pick<Read, "starts" | "rows">;
  readonly agents: Read["agents"];
  readonly pricesAt?: number;
}

const exists = (path: string) =>
  NodeFS.stat(path).then(
    () => true,
    () => false,
  );

export const existing = async (folders: ReadonlyArray<string>) => {
  const found = await Promise.all(folders.map(exists));
  return folders.filter((_, index) => found[index]);
};

const isInside = (file: string, folder: string) => file.startsWith(folder + NodePath.sep);

const once = (records: ReadonlyArray<UsageRecord>) => {
  const kept: Array<UsageRecord> = [];
  const places = new Map<string, number>();
  for (const record of records) {
    const place = record.dedupeKey === null ? undefined : places.get(record.dedupeKey);
    if (place !== undefined) {
      kept[place] = mergeUsageCopies(kept[place]!, record);
      continue;
    }
    if (record.dedupeKey !== null) places.set(record.dedupeKey, kept.length);
    kept.push(record);
  }
  return kept;
};

const readTranscripts = async (
  agent: Descriptor,
  { format, fileName }: (typeof transcripts)[keyof typeof transcripts],
  path: string,
  since: number,
) => {
  const saved = await Saved.load(path, agent.format);
  const { files, failedPaths } = await listTranscriptFiles(
    await existing(agent.folders),
    since,
    fileName === undefined ? undefined : { fileName },
  );
  const recent = (record: UsageRecord) => record.timestampMs >= since;
  const next = new Map<string, Saved.SavedFile>();
  let unread = failedPaths;
  let changed = false;

  const queue = files.values();
  const readQueued = async () => {
    for (const { path: file, size, mtimeMs } of queue) {
      const before = saved.get(file);
      if (before?.size === size && before.mtimeMs === mtimeMs) {
        next.set(file, before);
        continue;
      }
      const read = await readTranscriptRecords(file, format, before?.position);
      if (read === null) {
        unread += 1;
        if (before) next.set(file, before);
        continue;
      }
      changed = true;
      next.set(file, {
        size,
        mtimeMs,
        position: read.position,
        records: once([...(read.resumed ? (before?.records ?? []) : []), ...read.records]).filter(
          recent,
        ),
        tail: read.tailRecords.filter(recent),
      });
    }
  };
  await Promise.all(Array.from({ length: FILES_AT_ONCE }, readQueued));

  for (const [file, before] of saved) {
    if (next.has(file)) continue;
    const records = [...before.records, ...before.tail].filter(recent);
    if (records.length > 0 && agent.folders.some((folder) => isInside(file, folder))) {
      next.set(file, before);
    } else changed = true;
  }
  if (changed) await Saved.save(path, next);
  return {
    records: Array.from(next.values(), ({ records, tail }) => [...records, ...tail]).flat(),
    unread,
  };
};

const readAntigravity = async (agent: Descriptor, path: string, since: number) => {
  const cache = makeAntigravityUsageCache();
  for (const [database, entry] of decodeAntigravityUsageCache(await Saved.readJson(path))) {
    cache.databases.set(database, entry);
  }
  const folders = await Promise.all(
    (await existing(agent.folders)).map(async (folder) => {
      const conversations = NodePath.join(folder, "conversations");
      return NodeFS.realpath((await exists(conversations)) ? conversations : folder);
    }),
  );
  const { files, errors } = await Effect.runPromise(
    readAntigravityUsage([...new Set(folders)], since, cache, since).pipe(
      Effect.provide(Layer.merge(NodeFileSystem.layer, NodePathService.layer)),
    ),
  );
  if (cache.dirty) await Saved.write(path, encodeAntigravityUsageCache(cache));
  return { records: files.flatMap(({ records }) => records), unread: errors.length };
};

const rowOf =
  (at: (bucket: UsageBucket) => string) =>
  (bucket: UsageBucket): Row => ({
    at: at(bucket),
    agent: bucket.sourcePath ?? bucket.provider,
    model: bucket.model,
    tokens: {
      input: bucket.totals.uncachedInputTokens,
      cacheRead: bucket.totals.cachedInputTokens,
      cacheWrite: bucket.totals.cacheCreationTokens,
      output: bucket.totals.outputTokens,
    },
    costUsd: bucket.costUsd,
    costByType: bucket.categoryCostUsd ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    savedUsd: bucket.cacheSavingsUsd,
    unpricedTokens: bucket.unpricedTokens ?? 0,
  });

const lastDays = (today: string, count: number) =>
  Array.from({ length: count }, (_, index) =>
    new Date(Date.parse(`${today}T00:00:00Z`) - (count - 1 - index) * DAY_MS)
      .toISOString()
      .slice(0, 10),
  );

/** Reads what each agent saved about its sessions, and adds it up. */
export const scan = async ({ agents, saved, timeZone, now }: ScanInput): Promise<Scan> => {
  await NodeFS.mkdir(saved, { recursive: true });
  const since = now - KEPT_MS;
  const [{ rates, at: pricesAt }, read] = await Promise.all([
    agents.length === 0
      ? { rates: new Map(), at: undefined }
      : prices(NodePath.join(saved, "prices.json"), now),
    (async () => {
      const all: Array<{ agent: string; records: ReadonlyArray<UsageRecord>; unread: number }> = [];
      for (const agent of agents) {
        const path = Saved.pathOf(saved, agent.agent);
        all.push({
          agent: agent.agent,
          ...(await (agent.format === "antigravity"
            ? readAntigravity(agent, path, since)
            : readTranscripts(agent, transcripts[agent.format], path, since))),
        });
      }
      return all;
    })(),
  ]);

  const today = makeUsageDayFormatter(timeZone)(now) ?? new Date(now).toISOString().slice(0, 10);
  const days = lastDays(today, MOST_DAYS);
  const untilTimeMs = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
  const sinceTimeMs = untilTimeMs - DAY_MS;
  const window = { timeZone, sinceDay: days[0]!, untilDay: today, rates };
  const added = (aggregator: UsageAggregator) => {
    for (const { agent, records } of read) {
      for (const record of records) aggregator.add(record, agent);
    }
    return aggregator.finish().buckets;
  };
  return {
    days: {
      starts: days,
      rows: added(new UsageAggregator(window)).map(rowOf((bucket) => bucket.day)),
    },
    hours: {
      starts: Array.from({ length: 24 }, (_, index) =>
        new Date(sinceTimeMs + index * HOUR_MS).toISOString(),
      ),
      rows: added(
        new UsageAggregator({ ...window, resolution: "hour", sinceTimeMs, untilTimeMs }),
      ).map(rowOf((bucket) => bucket.hourStart ?? bucket.day)),
    },
    agents: read.map(({ agent, unread }) => ({ agent, unreadFiles: unread })),
    ...(pricesAt === undefined ? {} : { pricesAt }),
  };
};
