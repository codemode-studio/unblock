import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import type { TranscriptParsePosition } from "@unblock/orchestration/usage/usageTranscriptReader";
import type { UsageProviderKind } from "@unblock/orchestration-contracts/usage";
import type { UsageRecord, UsageSpeed } from "@unblock/provider-core/server/usage";

const VERSION = 1;

export const pathOf = (folder: string, agent: string) =>
  NodePath.join(folder, `history-${agent}.json`);

export interface SavedFile {
  readonly size: number;
  readonly mtimeMs: number;
  readonly position: TranscriptParsePosition;
  readonly records: ReadonlyArray<UsageRecord>;
  /** From a last line still being written, read again next time. */
  readonly tail: ReadonlyArray<UsageRecord>;
}

type PackedRecord = readonly [
  timestampMs: number,
  model: number,
  session: number,
  uncachedInput: number,
  cachedInput: number,
  cacheCreation: number,
  cacheCreation1h: number,
  output: number,
  reasoning: number,
  reportedCostUsd: number | null,
  speed: UsageSpeed,
  modelCalls: number,
  rateModel: number,
  dedupeKey: string | null,
];

interface Document {
  readonly version: number;
  readonly names: ReadonlyArray<string>;
  readonly files: Readonly<
    Record<
      string,
      Pick<SavedFile, "size" | "mtimeMs" | "position"> & {
        readonly records: ReadonlyArray<PackedRecord>;
        readonly tail: ReadonlyArray<PackedRecord>;
      }
    >
  >;
}

/** The file's JSON, or undefined when there is none that reads. */
export const readJson = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await NodeFS.readFile(path, "utf8"));
  } catch {
    return undefined;
  }
};

/** What was read of each session file, so the next read starts where it ended and a deleted file still counts. */
export const load = async (path: string, provider: UsageProviderKind) => {
  const files = new Map<string, SavedFile>();
  const document = (await readJson(path)) as Document | undefined;
  if (document?.version !== VERSION) return files;
  const name = (index: number) => document.names[index] ?? "";
  const unpack = ([
    timestampMs,
    model,
    session,
    uncached,
    cached,
    creation,
    creation1h,
    output,
    reasoning,
    reportedCostUsd,
    speed,
    modelCalls,
    rateModel,
    dedupeKey,
  ]: PackedRecord): UsageRecord => {
    return {
      provider,
      timestampMs,
      model: name(model),
      sessionId: name(session),
      totals: {
        uncachedInputTokens: uncached,
        cachedInputTokens: cached,
        cacheCreationTokens: creation,
        outputTokens: output,
        reasoningTokens: reasoning,
      },
      reportedCostUsd,
      speed,
      dedupeKey,
      ...(creation1h > 0 ? { cacheCreation1hTokens: creation1h } : {}),
      ...(modelCalls > 0 ? { modelCalls } : {}),
      ...(rateModel >= 0 ? { rateModel: name(rateModel) } : {}),
    };
  };
  for (const [file, saved] of Object.entries(document.files)) {
    files.set(file, {
      ...saved,
      records: saved.records.map(unpack),
      tail: saved.tail.map(unpack),
    });
  }
  return files;
};

export const save = async (path: string, files: ReadonlyMap<string, SavedFile>) => {
  const names = new Map<string, number>();
  const index = (name: string) => {
    const known = names.get(name);
    if (known !== undefined) return known;
    names.set(name, names.size);
    return names.size - 1;
  };
  const pack = (record: UsageRecord): PackedRecord => [
    record.timestampMs,
    index(record.model),
    index(record.sessionId),
    record.totals.uncachedInputTokens,
    record.totals.cachedInputTokens,
    record.totals.cacheCreationTokens,
    record.cacheCreation1hTokens ?? 0,
    record.totals.outputTokens,
    record.totals.reasoningTokens,
    record.reportedCostUsd,
    record.speed,
    record.modelCalls ?? 0,
    record.rateModel === undefined ? -1 : index(record.rateModel),
    record.dedupeKey,
  ];
  const packed = Object.fromEntries(
    Array.from(files, ([file, saved]) => [
      file,
      { ...saved, records: saved.records.map(pack), tail: saved.tail.map(pack) },
    ]),
  );
  const document: Document = { version: VERSION, names: [...names.keys()], files: packed };
  await write(path, JSON.stringify(document));
};

/** Replaces the file whole, readable only by its owner. */
export const write = async (path: string, contents: string) => {
  const next = `${path}.next`;
  await NodeFS.writeFile(next, contents, { mode: 0o600 });
  await NodeFS.rename(next, path);
};
